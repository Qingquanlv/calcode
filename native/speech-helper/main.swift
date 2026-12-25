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

final class SpeechSession: @unchecked Sendable {
  private let audioEngine = AVAudioEngine()
  private var recognizer: SFSpeechRecognizer?
  private var request: SFSpeechAudioBufferRecognitionRequest?
  private var task: SFSpeechRecognitionTask?
  private var latestText = ""
  private var stopping = false
  private var finished = false
  private var readyEmitted = false
  private var listenersInstalled = false
  private var usingOnDevice = false
  private var fellBackToServer = false
  private var generation = 0
  private var sigTermSource: DispatchSourceSignal?
  private var sigIntSource: DispatchSourceSignal?
  private var configObserver: NSObjectProtocol?

  func start(localeId: String) {
    requestPermissions { [weak self] errorCode in
      guard let self else { return }
      if let code = errorCode {
        failAndExit(code)
      }
      DispatchQueue.main.async {
        self.beginRecognition(localeId: localeId)
      }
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

  private func beginRecognition(localeId: String) {
    let chosenRecognizer =
      SFSpeechRecognizer(locale: Locale(identifier: localeId))
      ?? SFSpeechRecognizer(locale: Locale(identifier: "zh-CN"))
      ?? SFSpeechRecognizer()

    guard let recognizer = chosenRecognizer, recognizer.isAvailable else {
      failAndExit("UNAVAILABLE")
    }
    self.recognizer = recognizer

    installStopListeners()
    installAudioConfigObserver()
    startRecognitionTask(preferOnDevice: recognizer.supportsOnDeviceRecognition)
  }

  private func startRecognitionTask(preferOnDevice: Bool) {
    guard let recognizer, !finished else { return }
    generation += 1
    let currentGen = generation

    task?.cancel()
    task = nil
    request?.endAudio()
    request = nil

    let req = SFSpeechAudioBufferRecognitionRequest()
    req.shouldReportPartialResults = true
    if #available(macOS 13.0, *) {
      req.addsPunctuation = true
    }
    if preferOnDevice && recognizer.supportsOnDeviceRecognition {
      req.requiresOnDeviceRecognition = true
      usingOnDevice = true
    } else {
      req.requiresOnDeviceRecognition = false
      usingOnDevice = false
    }
    self.request = req

    if !startAudioCapture(for: req) {
      failAndExit("AUDIO_FAILED")
    }

    self.task = recognizer.recognitionTask(with: req) { [weak self] result, error in
      guard let self else { return }
      DispatchQueue.main.async {
        if self.finished || currentGen != self.generation { return }
        if let result {
          let text = result.bestTranscription.formattedString
          if !text.isEmpty {
            self.latestText = text
          }
          if result.isFinal {
            self.finishAndExit(finalText: self.latestText)
            return
          }
          if !text.isEmpty {
            emit(SpeechOutput(type: "partial", text: text, code: nil, detail: nil))
          }
        }
        if let error {
          if self.stopping || !self.latestText.isEmpty {
            self.finishAndExit(finalText: self.latestText)
            return
          }
          let nsError = error as NSError
          let isNoSpeech = nsError.domain == "kAFAssistantErrorDomain" && nsError.code == 1110
          // macOS reports supportsOnDeviceRecognition = true even when offline assets are absent
          // or fail to start; fall back once to Apple's online recognition before failing.
          if self.usingOnDevice && !self.fellBackToServer && !isNoSpeech {
            self.fellBackToServer = true
            self.cleanupAudio()
            self.startRecognitionTask(preferOnDevice: false)
            return
          }
          self.cleanupAudio()
          self.finished = true
          failAndExit(isNoSpeech ? "NO_SPEECH" : "RECOGNITION_FAILED", detail: nsError.localizedDescription)
        }
      }
    }

    if !readyEmitted {
      readyEmitted = true
      emit(SpeechOutput(type: "ready", text: nil, code: nil, detail: nil))
    }
  }

  private func startAudioCapture(for req: SFSpeechAudioBufferRecognitionRequest) -> Bool {
    cleanupAudio()
    let inputNode = audioEngine.inputNode
    audioEngine.prepare()
    let outputFormat = inputNode.outputFormat(forBus: 0)
    let inputFormat = inputNode.inputFormat(forBus: 0)
    let validOutput = outputFormat.sampleRate > 0 && outputFormat.channelCount > 0
    let validInput = inputFormat.sampleRate > 0 && inputFormat.channelCount > 0
    guard validOutput || validInput else {
      return false
    }

    // Passing nil format lets AVAudioEngine match the active hardware format automatically,
    // avoiding NSException crashes on Bluetooth HFP or multi-channel audio devices.
    inputNode.installTap(onBus: 0, bufferSize: 1024, format: nil) { [weak req] buffer, _ in
      req?.append(buffer)
    }

    do {
      try audioEngine.start()
      return true
    } catch {
      inputNode.removeTap(onBus: 0)
      return false
    }
  }

  private func installAudioConfigObserver() {
    guard configObserver == nil else { return }
    configObserver = NotificationCenter.default.addObserver(
      forName: .AVAudioEngineConfigurationChange,
      object: audioEngine,
      queue: .main
    ) { [weak self] _ in
      guard let self, !self.stopping, !self.finished, let req = self.request else { return }
      _ = self.startAudioCapture(for: req)
    }
  }

  private func installStopListeners() {
    guard !listenersInstalled else { return }
    listenersInstalled = true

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
    request?.endAudio()

    // Guarantee exit even if SFSpeechRecognizer does not deliver an extra isFinal callback.
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.8) { [weak self] in
      guard let self, !self.finished else { return }
      self.finishAndExit(finalText: self.latestText)
    }
  }

  private func cleanupAudio() {
    if audioEngine.isRunning {
      audioEngine.stop()
    }
    audioEngine.inputNode.removeTap(onBus: 0)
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
