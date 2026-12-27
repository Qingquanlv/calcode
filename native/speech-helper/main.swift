import AVFoundation
import Foundation
import Speech

struct SpeechOutput: Encodable {
  let type: String
  let text: String?
  let code: String?
  let detail: String?
}

func emit(_ payload: SpeechOutput) {
  let encoder = JSONEncoder()
  if let data = try? encoder.encode(payload),
     let line = String(data: data, encoding: .utf8) {
    print(line)
    fflush(stdout)
  }
}

func failAndExit(_ code: String, detail: String? = nil) -> Never {
  emit(SpeechOutput(type: "error", text: nil, code: code, detail: detail))
  exit(1)
}

func parseLocaleArg() -> String {
  let args = CommandLine.arguments
  if let idx = args.firstIndex(of: "--locale"), idx + 1 < args.count {
    let val = args[idx + 1].trimmingCharacters(in: .whitespacesAndNewlines)
    if !val.isEmpty {
      return val
    }
  }
  return "zh-CN"
}

func classifyRecognitionError(_ error: Error) -> (code: String, detail: String) {
  let nsErr = error as NSError
  let desc = nsErr.localizedDescription.trimmingCharacters(in: .whitespacesAndNewlines)
  let lower = desc.lowercased()
  let detail = desc.isEmpty
    ? "\(nsErr.domain) (\(nsErr.code))"
    : "\(nsErr.domain) (\(nsErr.code)): \(desc)"

  if nsErr.code == 1110 || lower.contains("no speech") {
    return ("NO_SPEECH", detail)
  }
  if lower.contains("not authorized") || lower.contains("denied") || nsErr.code == 1700 {
    return ("SPEECH_DENIED", detail)
  }
  if lower.contains("dictation") || lower.contains("siri") && lower.contains("disabled") {
    return ("DICTATION_DISABLED", detail)
  }
  if nsErr.code == 209 || lower.contains("internet") || lower.contains("offline") || lower.contains("network") || lower.contains("unavailable") {
    return ("UNAVAILABLE", detail)
  }
  return ("RECOGNITION_FAILED", detail)
}

private let fullWidthPunctuation: Set<Character> = ["。", "！", "？", "，", "、", "；", "："]

func joinTranscriptSegments(_ a: String, _ b: String) -> String {
  let left = a.trimmingCharacters(in: .whitespacesAndNewlines)
  let right = b.trimmingCharacters(in: .whitespacesAndNewlines)
  if left.isEmpty { return right }
  if right.isEmpty { return left }
  if let last = left.last, fullWidthPunctuation.contains(last) {
    return left + right
  }
  return left + " " + right
}

func normalizeForCompare(_ text: String) -> [Character] {
  var chars: [Character] = []
  chars.reserveCapacity(text.count)
  for scalar in text.lowercased().unicodeScalars {
    if CharacterSet.letters.contains(scalar) || CharacterSet.decimalDigits.contains(scalar) {
      chars.append(Character(scalar))
    }
  }
  return chars
}

func hasPrefixChars(_ full: [Character], _ prefix: [Character]) -> Bool {
  if prefix.isEmpty { return false }
  if full.count < prefix.count { return false }
  for i in 0..<prefix.count {
    if full[i] != prefix[i] { return false }
  }
  return true
}

func commonPrefixCount(_ a: [Character], _ b: [Character]) -> Int {
  let limit = min(a.count, b.count)
  var count = 0
  while count < limit && a[count] == b[count] {
    count += 1
  }
  return count
}

func diceCharSimilarity(_ a: [Character], _ b: [Character]) -> Double {
  if a.isEmpty || b.isEmpty { return 0 }
  var counts: [Character: Int] = [:]
  for ch in a {
    counts[ch, default: 0] += 1
  }
  var shared = 0
  for ch in b {
    if let remaining = counts[ch], remaining > 0 {
      shared += 1
      counts[ch] = remaining - 1
    }
  }
  return (2.0 * Double(shared)) / Double(a.count + b.count)
}

final class SpeechSession: @unchecked Sendable {
  private let audioEngine = AVAudioEngine()
  private let requestLock = NSLock()
  private var recognizer: SFSpeechRecognizer?
  private var currentRequest: SFSpeechAudioBufferRecognitionRequest?
  private var task: SFSpeechRecognitionTask?
  private var audioTapInstalled = false

  // Two-level transcript tracking:
  // - lockedCommittedText: finalized from earlier SFSpeechRecognitionTask instances (never re-emitted by a new task).
  // - inTaskCommittedText: committed when Apple resets bestTranscription mid-task after a pause.
  // - activeText: current live utterance inside the active task.
  private var lockedCommittedText = ""
  private var inTaskCommittedText = ""
  private var activeText = ""
  private var activeFirstSegmentTs: TimeInterval?
  private var activeLastSegmentEnd: TimeInterval?
  private var lastActiveUpdateAt: Date?
  private var sawEmptySinceActive = false
  private var activeUtteranceFinalized = false
  private var lastEmittedPartial = ""
  private var noSpeechRestartCount = 0

  private var currentLocaleId = "zh-CN"
  private var usingOnDevice = false
  private var didFallbackFromOnDevice = false
  private var hasEmittedReady = false
  private var stopListenersInstalled = false
  private var stopping = false
  private var finished = false
  private var sigTermSource: DispatchSourceSignal?
  private var sigIntSource: DispatchSourceSignal?
  private var configObserver: NSObjectProtocol?

  func start(localeId: String) {
    self.currentLocaleId = localeId
    requestPermissions { [weak self] errorCode in
      guard let self else { return }
      if let code = errorCode {
        failAndExit(code)
      }
      DispatchQueue.main.async {
        self.beginRecognition(localeId: localeId, preferOnDevice: true)
      }
    }
  }

  private func setCurrentRequest(_ req: SFSpeechAudioBufferRecognitionRequest?) {
    requestLock.lock()
    currentRequest = req
    requestLock.unlock()
  }

  private func endCurrentRequest() {
    requestLock.lock()
    let req = currentRequest
    currentRequest = nil
    requestLock.unlock()
    req?.endAudio()
  }

  private func appendAudioBuffer(_ buffer: AVAudioPCMBuffer) {
    requestLock.lock()
    let req = currentRequest
    requestLock.unlock()
    req?.append(buffer)
  }

  private func fullTranscript() -> String {
    let inTask = joinTranscriptSegments(inTaskCommittedText, activeText)
    return joinTranscriptSegments(lockedCommittedText, inTask)
  }

  private func resetActiveTracking() {
    activeText = ""
    activeFirstSegmentTs = nil
    activeLastSegmentEnd = nil
    lastActiveUpdateAt = nil
    sawEmptySinceActive = false
    activeUtteranceFinalized = false
  }

  private func commitActiveIntoInTask() {
    if !activeText.isEmpty {
      inTaskCommittedText = joinTranscriptSegments(inTaskCommittedText, activeText)
    }
    resetActiveTracking()
  }

  private func lockCurrentTaskTranscript() {
    let combined = fullTranscript()
    lockedCommittedText = combined
    inTaskCommittedText = ""
    resetActiveTracking()
  }

  private func applyRecognitionResult(_ result: SFSpeechRecognitionResult, now: Date) {
    let text = result.bestTranscription.formattedString.trimmingCharacters(in: .whitespacesAndNewlines)
    let segments = result.bestTranscription.segments

    if text.isEmpty {
      if !activeText.isEmpty {
        sawEmptySinceActive = true
      }
      return
    }

    noSpeechRestartCount = 0
    let newNorm = normalizeForCompare(text)

    // If Apple previously reset mid-task and later self-heals by re-emitting the full
    // in-task transcript (including inTaskCommittedText), fold inTaskCommittedText back in
    // instead of duplicating it.
    if !inTaskCommittedText.isEmpty {
      let inTaskNorm = normalizeForCompare(inTaskCommittedText)
      if hasPrefixChars(newNorm, inTaskNorm) && newNorm.count >= inTaskNorm.count {
        inTaskCommittedText = ""
        activeText = text
        updateActiveMetadata(segments: segments, result: result, now: now)
        return
      }
    }

    if activeText.isEmpty {
      activeText = text
      updateActiveMetadata(segments: segments, result: result, now: now)
      return
    }

    let prevNorm = normalizeForCompare(activeText)
    let isExtension = hasPrefixChars(newNorm, prevNorm)
    let commonPrefix = commonPrefixCount(prevNorm, newNorm)
    let minLen = min(prevNorm.count, newNorm.count)
    let prefixRatio = minLen > 0 ? Double(commonPrefix) / Double(minLen) : 0.0
    let similarity = diceCharSimilarity(prevNorm, newNorm)
    let elapsed = lastActiveUpdateAt.map { now.timeIntervalSince($0) } ?? 0

    let firstSeg = segments.first
    let newFirstTs = firstSeg?.timestamp ?? 0
    let hasValidNewTs = newFirstTs > 0.05 || (firstSeg?.duration ?? 0) > 0.01
    let hasValidPrevTs = (activeFirstSegmentTs ?? 0) > 0.05 || (activeLastSegmentEnd ?? 0) > 0.05

    let tsJumpedForward =
      !isExtension &&
      hasValidNewTs &&
      hasValidPrevTs &&
      newFirstTs > (activeFirstSegmentTs ?? 0) + 0.5 &&
      newFirstTs >= (activeLastSegmentEnd ?? 0) - 0.15

    let tsResetToStart =
      !isExtension &&
      hasValidNewTs &&
      hasValidPrevTs &&
      (activeFirstSegmentTs ?? 0) > 1.0 &&
      newFirstTs < (activeFirstSegmentTs ?? 0) - 0.8

    let emptyReset = sawEmptySinceActive && !isExtension && prefixRatio < 0.5
    let metadataFinalizedReset = activeUtteranceFinalized && !isExtension && prefixRatio < 0.5
    let sharpDropReset = prevNorm.count >= 4 && newNorm.count * 2 <= prevNorm.count && prefixRatio < 0.5
    let pauseDivergenceReset =
      elapsed >= 0.7 &&
      prevNorm.count >= 2 &&
      !isExtension &&
      prefixRatio < 0.4 &&
      similarity < 0.5

    if tsJumpedForward || tsResetToStart || emptyReset || metadataFinalizedReset || sharpDropReset || pauseDivergenceReset {
      commitActiveIntoInTask()
    }

    activeText = text
    updateActiveMetadata(segments: segments, result: result, now: now)
  }

  private func updateActiveMetadata(segments: [SFTranscriptionSegment], result: SFSpeechRecognitionResult, now: Date) {
    sawEmptySinceActive = false
    lastActiveUpdateAt = now
    if let first = segments.first, (first.timestamp > 0.05 || first.duration > 0.01) {
      activeFirstSegmentTs = first.timestamp
    }
    if let last = segments.last, (last.timestamp > 0.05 || last.duration > 0.01) {
      activeLastSegmentEnd = last.timestamp + last.duration
    }
    if #available(macOS 11.0, *) {
      activeUtteranceFinalized = (result.speechRecognitionMetadata != nil)
    }
  }

  private func requestPermissions(completion: @escaping @Sendable (String?) -> Void) {
    let checkSpeech = {
      let current = SFSpeechRecognizer.authorizationStatus()
      switch current {
      case .authorized:
        completion(nil)
      case .denied, .restricted:
        completion("SPEECH_DENIED")
      case .notDetermined:
        SFSpeechRecognizer.requestAuthorization { status in
          completion(status == .authorized ? nil : "SPEECH_DENIED")
        }
      @unknown default:
        completion("SPEECH_DENIED")
      }
    }

    switch AVCaptureDevice.authorizationStatus(for: .audio) {
    case .authorized:
      checkSpeech()
    case .denied, .restricted:
      completion("MIC_DENIED")
    case .notDetermined:
      AVCaptureDevice.requestAccess(for: .audio) { granted in
        if granted {
          checkSpeech()
        } else {
          completion("MIC_DENIED")
        }
      }
    @unknown default:
      completion("MIC_DENIED")
    }
  }

  private func ensureAudioRunning() {
    if audioEngine.isRunning && audioTapInstalled {
      return
    }
    let inputNode = audioEngine.inputNode
    audioEngine.prepare()
    let outputFormat = inputNode.outputFormat(forBus: 0)
    let inputFormat = inputNode.inputFormat(forBus: 0)
    let validOutput = outputFormat.sampleRate > 0 && outputFormat.channelCount > 0
    let validInput = inputFormat.sampleRate > 0 && inputFormat.channelCount > 0
    guard validOutput || validInput else {
      failAndExit("AUDIO_FAILED")
    }

    inputNode.removeTap(onBus: 0)
    // Passing nil format lets AVAudioEngine match the active hardware format automatically,
    // avoiding NSException crashes on Bluetooth HFP or multi-channel audio devices.
    inputNode.installTap(onBus: 0, bufferSize: 1024, format: nil) { [weak self] buffer, _ in
      self?.appendAudioBuffer(buffer)
    }
    audioTapInstalled = true

    do {
      try audioEngine.start()
    } catch {
      inputNode.removeTap(onBus: 0)
      audioTapInstalled = false
      failAndExit("AUDIO_FAILED", detail: error.localizedDescription)
    }
  }

  private func installAudioConfigObserver() {
    guard configObserver == nil else { return }
    configObserver = NotificationCenter.default.addObserver(
      forName: .AVAudioEngineConfigurationChange,
      object: audioEngine,
      queue: .main
    ) { [weak self] _ in
      guard let self, !self.stopping, !self.finished else { return }
      if self.audioEngine.isRunning {
        self.audioEngine.stop()
      }
      if self.audioTapInstalled {
        self.audioEngine.inputNode.removeTap(onBus: 0)
        self.audioTapInstalled = false
      }
      self.ensureAudioRunning()
    }
  }

  private func beginRecognition(localeId: String, preferOnDevice: Bool) {
    if finished || stopping { return }

    let chosenRecognizer =
      SFSpeechRecognizer(locale: Locale(identifier: localeId))
      ?? SFSpeechRecognizer(locale: Locale(identifier: "zh-CN"))
      ?? SFSpeechRecognizer()

    guard let recognizer = chosenRecognizer, recognizer.isAvailable else {
      failAndExit("UNAVAILABLE")
    }
    self.recognizer = recognizer

    ensureAudioRunning()
    installStopListeners()
    installAudioConfigObserver()
    startRecognitionTask(preferOnDevice: preferOnDevice)

    if !hasEmittedReady {
      hasEmittedReady = true
      emit(SpeechOutput(type: "ready", text: nil, code: nil, detail: nil))
    }
  }

  private func startRecognitionTask(preferOnDevice: Bool) {
    if finished || stopping { return }
    guard let recognizer else {
      failAndExit("UNAVAILABLE")
    }

    let previousTask = self.task
    self.task = nil
    endCurrentRequest()
    previousTask?.cancel()

    let req = SFSpeechAudioBufferRecognitionRequest()
    req.shouldReportPartialResults = true
    if #available(macOS 13.0, *) {
      req.addsPunctuation = true
    }
    let useOnDevice = preferOnDevice && recognizer.supportsOnDeviceRecognition
    req.requiresOnDeviceRecognition = useOnDevice
    self.usingOnDevice = useOnDevice
    setCurrentRequest(req)

    var currentTask: SFSpeechRecognitionTask?
    currentTask = recognizer.recognitionTask(with: req) { [weak self] result, error in
      guard let self else { return }
      DispatchQueue.main.async {
        if self.finished || self.task !== currentTask { return }
        if let result {
          self.applyRecognitionResult(result, now: Date())
          let combined = self.fullTranscript()
          if result.isFinal {
            if self.stopping {
              self.finishAndExit(finalText: combined)
              return
            }
            // Apple finalized the task on a pause or duration boundary while the user is
            // still dictating: lock the transcript and seamlessly rotate to a fresh task.
            self.lockCurrentTaskTranscript()
            if !combined.isEmpty && combined != self.lastEmittedPartial {
              self.lastEmittedPartial = combined
              emit(SpeechOutput(type: "partial", text: combined, code: nil, detail: nil))
            }
            self.startRecognitionTask(preferOnDevice: !self.didFallbackFromOnDevice)
            return
          }
          if !combined.isEmpty && combined != self.lastEmittedPartial {
            self.lastEmittedPartial = combined
            emit(SpeechOutput(type: "partial", text: combined, code: nil, detail: nil))
          }
        }
        if let error {
          let combined = self.fullTranscript()
          if self.stopping {
            self.finishAndExit(finalText: combined)
            return
          }
          let classified = classifyRecognitionError(error)
          if classified.code == "NO_SPEECH" && !combined.isEmpty && self.noSpeechRestartCount < 8 {
            // User paused silently after speaking; preserve prior text and keep listening.
            self.noSpeechRestartCount += 1
            self.lockCurrentTaskTranscript()
            self.startRecognitionTask(preferOnDevice: !self.didFallbackFromOnDevice)
            return
          }
          if !combined.isEmpty {
            self.finishAndExit(finalText: combined)
            return
          }
          // On Apple Silicon macOS, supportsOnDeviceRecognition can report true even when
          // offline dictation assets are missing or unavailable. Automatically fall back once
          // to standard recognition before surfacing an error.
          if self.usingOnDevice && !self.didFallbackFromOnDevice && classified.code != "NO_SPEECH" && classified.code != "SPEECH_DENIED" {
            self.didFallbackFromOnDevice = true
            fputs("[speech-helper] on-device recognition failed (\(classified.detail)); falling back to standard recognition\n", stderr)
            self.startRecognitionTask(preferOnDevice: false)
            return
          }
          self.cleanupAudio()
          self.finished = true
          failAndExit(classified.code, detail: classified.detail)
        }
      }
    }
    self.task = currentTask
  }

  private func installStopListeners() {
    if stopListenersInstalled { return }
    stopListenersInstalled = true

    signal(SIGTERM, SIG_IGN)
    signal(SIGINT, SIG_IGN)

    let term = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
    term.setEventHandler { [weak self] in self?.requestStop() }
    term.resume()
    sigTermSource = term

    let intr = DispatchSource.makeSignalSource(signal: SIGINT, queue: .main)
    intr.setEventHandler { [weak self] in self?.requestStop() }
    intr.resume()
    sigIntSource = intr

    // Parent process can close stdin to signal a graceful flush of the final transcript.
    DispatchQueue.global(qos: .utility).async { [weak self] in
      let handle = FileHandle.standardInput
      while true {
        let chunk = handle.availableData
        if chunk.isEmpty {
          break
        }
      }
      DispatchQueue.main.async {
        self?.requestStop()
      }
    }
  }

  private func requestStop() {
    if stopping || finished { return }
    stopping = true
    cleanupAudio()
    endCurrentRequest()

    // Guarantee exit even if SFSpeechRecognizer does not deliver an extra isFinal callback.
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.8) { [weak self] in
      guard let self, !self.finished else { return }
      self.finishAndExit(finalText: self.fullTranscript())
    }
  }

  private func cleanupAudio() {
    endCurrentRequest()
    if audioEngine.isRunning {
      audioEngine.stop()
    }
    if audioTapInstalled {
      audioEngine.inputNode.removeTap(onBus: 0)
      audioTapInstalled = false
    }
  }

  private func finishAndExit(finalText: String) {
    if finished { return }
    finished = true
    if let observer = configObserver {
      NotificationCenter.default.removeObserver(observer)
      configObserver = nil
    }
    cleanupAudio()
    task?.finish()
    emit(SpeechOutput(type: "final", text: finalText, code: nil, detail: nil))
    exit(0)
  }
}

let localeId = parseLocaleArg()
let session = SpeechSession()
session.start(localeId: localeId)
RunLoop.main.run()
