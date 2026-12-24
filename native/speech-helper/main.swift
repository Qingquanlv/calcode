import AVFoundation
import Foundation
import Speech

struct SpeechOutput: Encodable {
  let type: String
  let text: String?
  let code: String?
}

func emit(_ payload: SpeechOutput) {
  let encoder = JSONEncoder()
  if let data = try? encoder.encode(payload),
     let line = String(data: data, encoding: .utf8) {
    print(line)
    fflush(stdout)
  }
}

func failAndExit(_ code: String) -> Never {
  emit(SpeechOutput(type: "error", text: nil, code: code))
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
  private var sigTermSource: DispatchSourceSignal?
  private var sigIntSource: DispatchSourceSignal?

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

    let req = SFSpeechAudioBufferRecognitionRequest()
    req.shouldReportPartialResults = true
    if #available(macOS 13.0, *) {
      req.addsPunctuation = true
    }
    if recognizer.supportsOnDeviceRecognition {
      req.requiresOnDeviceRecognition = true
    }
    self.request = req

    let inputNode = audioEngine.inputNode
    let format = inputNode.outputFormat(forBus: 0)
    guard format.sampleRate > 0 && format.channelCount > 0 else {
      failAndExit("AUDIO_FAILED")
    }

    inputNode.removeTap(onBus: 0)
    inputNode.installTap(onBus: 0, bufferSize: 1024, format: format) { [weak req] buffer, _ in
      req?.append(buffer)
    }

    audioEngine.prepare()
    do {
      try audioEngine.start()
    } catch {
      inputNode.removeTap(onBus: 0)
      failAndExit("AUDIO_FAILED")
    }

    installStopListeners()

    self.task = recognizer.recognitionTask(with: req) { [weak self] result, error in
      guard let self else { return }
      DispatchQueue.main.async {
        if self.finished { return }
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
            emit(SpeechOutput(type: "partial", text: text, code: nil))
          }
        }
        if error != nil {
          if self.stopping || !self.latestText.isEmpty {
            self.finishAndExit(finalText: self.latestText)
          } else {
            self.cleanupAudio()
            self.finished = true
            failAndExit("RECOGNITION_FAILED")
          }
        }
      }
    }

    emit(SpeechOutput(type: "ready", text: nil, code: nil))
  }

  private func installStopListeners() {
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
    cleanupAudio()
    task?.finish()
    emit(SpeechOutput(type: "final", text: finalText, code: nil))
    exit(0)
  }
}

let localeId = parseLocaleArg()
let session = SpeechSession()
session.start(localeId: localeId)
RunLoop.main.run()
