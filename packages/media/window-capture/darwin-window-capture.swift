import AVFoundation
import CoreGraphics
import CoreMedia
import CoreVideo
import Foundation
import ScreenCaptureKit

private let maxOutputWidth = 3840
private let maxOutputHeight = 2160
private let minWindowDimension = 16.0
private let maxWindowLayer = 8
private let mediaTimescale: CMTimeScale = 600
private let permissionSettingsPath = "System Settings > Privacy & Security > Screen & System Audio Recording"

private enum ExitCode: Int32 {
    case failure = 1
    case permissionDenied = 2
    case sigInt = 130
    case sigTerm = 143
}

private struct PermissionResult: Encodable {
    let granted: Bool
}

private struct WindowInfo: Encodable {
    let windowID: UInt32
    let ownerName: String
    let ownerPID: Int32
    let title: String
    let width: Int
    let height: Int
    let x: Int
    let y: Int
    let onScreen: Bool
    let isActive: Bool
}

private struct RecordResult: Encodable {
    let windowID: UInt32
    let ownerName: String
    let title: String
    let output: String
    let width: Int
    let height: Int
    let fps: Int
    let requestedDuration: Double
    let actualDuration: Double
    let framesWritten: Int
    let bytes: Int64
}

private enum Command {
    case checkPermission
    case list
    case record(RecordConfig)
}

private struct RecordConfig {
    let windowID: UInt32
    let outputPath: String
    let duration: Double
    let fps: Int
    let scale: Int
    let showsCursor: Bool
}

private enum HelperError: Error {
    case invalidArguments(String)
    case permissionDenied(String)
    case windowNotFound(String)
    case captureFailed(String)
    case interrupted(Int32)

    var exitCode: Int32 {
        switch self {
        case .invalidArguments, .windowNotFound, .captureFailed:
            return ExitCode.failure.rawValue
        case .permissionDenied:
            return ExitCode.permissionDenied.rawValue
        case .interrupted(let code):
            return code
        }
    }

    var formattedMessage: String {
        switch self {
        case .invalidArguments(let msg):
            return "INVALID_ARGUMENT: \(msg)"
        case .permissionDenied(let msg):
            return "PERMISSION_DENIED: \(msg)"
        case .windowNotFound(let msg):
            return "WINDOW_NOT_FOUND: \(msg)"
        case .captureFailed(let msg):
            return "CAPTURE_FAILED: \(msg)"
        case .interrupted(let code):
            return "INTERRUPTED: Capture stopped by signal (\(code))."
        }
    }
}

private func writeStderr(_ message: String) {
    if let data = "\(message)\n".data(using: .utf8) {
        FileHandle.standardError.write(data)
    }
}

private func writeJSON<T: Encodable>(_ value: T) throws {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys]
    let data = try encoder.encode(value)
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write(Data([0x0A]))
}

private func permissionDeniedError() -> HelperError {
    .permissionDenied(
        "macOS Screen Recording permission is not granted. Enable access for this app in \(permissionSettingsPath) and restart the host app if needed."
    )
}

private func isScreenCapturePermissionError(_ error: Error) -> Bool {
    let nsError = error as NSError
    if nsError.domain == SCStreamErrorDomain && nsError.code == SCStreamError.userDeclined.rawValue {
        return true
    }
    return false
}

private func parseArguments(_ rawArgs: [String]) throws -> Command {
    let args = Array(rawArgs.dropFirst())
    guard let mode = args.first else {
        throw HelperError.invalidArguments("Expected one of --check-permission, --list, or --record.")
    }

    switch mode {
    case "--check-permission":
        if args.count != 1 {
            throw HelperError.invalidArguments("--check-permission does not accept additional arguments.")
        }
        return .checkPermission

    case "--list":
        if args.count != 1 {
            throw HelperError.invalidArguments("--list does not accept additional arguments.")
        }
        return .list

    case "--record":
        var windowID: UInt32?
        var outputPath: String?
        var duration: Double?
        var fps: Int?
        var scale: Int?
        var showsCursor: Bool?

        var index = 1
        while index < args.count {
            let flag = args[index]
            guard index + 1 < args.count else {
                throw HelperError.invalidArguments("Missing value for \(flag).")
            }
            let value = args[index + 1]
            index += 2

            switch flag {
            case "--window-id":
                if windowID != nil {
                    throw HelperError.invalidArguments("Duplicate --window-id flag.")
                }
                guard let parsed = UInt32(value), parsed > 0 else {
                    throw HelperError.invalidArguments("--window-id must be a positive integer.")
                }
                windowID = parsed

            case "--output":
                if outputPath != nil {
                    throw HelperError.invalidArguments("Duplicate --output flag.")
                }
                guard value.hasPrefix("/"), value.lowercased().hasSuffix(".mp4") else {
                    throw HelperError.invalidArguments("--output must be an absolute path ending in .mp4.")
                }
                outputPath = value

            case "--duration":
                if duration != nil {
                    throw HelperError.invalidArguments("Duplicate --duration flag.")
                }
                guard let parsed = Double(value), parsed.isFinite, parsed >= 0.1, parsed <= 3600.0 else {
                    throw HelperError.invalidArguments("--duration must be a finite number between 0.1 and 3600.")
                }
                duration = parsed

            case "--fps":
                if fps != nil {
                    throw HelperError.invalidArguments("Duplicate --fps flag.")
                }
                guard let parsed = Int(value), parsed >= 1, parsed <= 120 else {
                    throw HelperError.invalidArguments("--fps must be an integer between 1 and 120.")
                }
                fps = parsed

            case "--scale":
                if scale != nil {
                    throw HelperError.invalidArguments("Duplicate --scale flag.")
                }
                guard let parsed = Int(value), parsed == 1 || parsed == 2 else {
                    throw HelperError.invalidArguments("--scale must be 1 or 2.")
                }
                scale = parsed

            case "--cursor":
                if showsCursor != nil {
                    throw HelperError.invalidArguments("Duplicate --cursor flag.")
                }
                if value == "true" {
                    showsCursor = true
                } else if value == "false" {
                    showsCursor = false
                } else {
                    throw HelperError.invalidArguments("--cursor must be true or false.")
                }

            default:
                throw HelperError.invalidArguments("Unknown option: \(flag).")
            }
        }

        guard let resolvedWindowID = windowID else {
            throw HelperError.invalidArguments("--record requires --window-id.")
        }
        guard let resolvedOutput = outputPath else {
            throw HelperError.invalidArguments("--record requires --output.")
        }
        guard let resolvedDuration = duration else {
            throw HelperError.invalidArguments("--record requires --duration.")
        }
        guard let resolvedFPS = fps else {
            throw HelperError.invalidArguments("--record requires --fps.")
        }

        return .record(RecordConfig(
            windowID: resolvedWindowID,
            outputPath: resolvedOutput,
            duration: resolvedDuration,
            fps: resolvedFPS,
            scale: scale ?? 1,
            showsCursor: showsCursor ?? false
        ))

    default:
        throw HelperError.invalidArguments("Unknown command: \(mode). Expected --check-permission, --list, or --record.")
    }
}

private func fetchShareableContent() async throws -> SCShareableContent {
    guard CGPreflightScreenCaptureAccess() else {
        throw permissionDeniedError()
    }
    do {
        return try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
    } catch {
        if isScreenCapturePermissionError(error) {
            throw permissionDeniedError()
        }
        throw HelperError.captureFailed("Failed to query capturable windows: \(error.localizedDescription)")
    }
}

private func isCapturableAppWindow(_ window: SCWindow) -> Bool {
    guard let owner = window.owningApplication else {
        return false
    }
    let ownerName = owner.applicationName.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !ownerName.isEmpty else {
        return false
    }
    if ownerName == "Window Server" || owner.bundleIdentifier == "com.apple.WindowManager" {
        return false
    }
    guard window.windowLayer >= 0 && window.windowLayer <= maxWindowLayer else {
        return false
    }
    let frame = window.frame
    guard frame.width.isFinite, frame.height.isFinite,
          frame.width >= minWindowDimension, frame.height >= minWindowDimension else {
        return false
    }
    return true
}

private func toWindowInfo(_ window: SCWindow) -> WindowInfo {
    let ownerName = window.owningApplication?.applicationName ?? ""
    let ownerPID = window.owningApplication?.processID ?? 0
    let title = window.title ?? ""
    let frame = window.frame
    let isActive: Bool
    if #available(macOS 13.1, *) {
        isActive = window.isActive
    } else {
        isActive = window.isOnScreen
    }
    return WindowInfo(
        windowID: window.windowID,
        ownerName: ownerName,
        ownerPID: ownerPID,
        title: title,
        width: Int(frame.width.rounded()),
        height: Int(frame.height.rounded()),
        x: Int(frame.origin.x.rounded()),
        y: Int(frame.origin.y.rounded()),
        onScreen: window.isOnScreen,
        isActive: isActive
    )
}

private func computeEvenPixelDimensions(frame: CGRect, scale: Int) -> (width: Int, height: Int) {
    var rawWidth = frame.width * Double(scale)
    var rawHeight = frame.height * Double(scale)

    if rawWidth > Double(maxOutputWidth) || rawHeight > Double(maxOutputHeight) {
        let factor = min(Double(maxOutputWidth) / rawWidth, Double(maxOutputHeight) / rawHeight)
        rawWidth *= factor
        rawHeight *= factor
    }

    let evenWidth = max(2, (Int(rawWidth.rounded()) / 2) * 2)
    let evenHeight = max(2, (Int(rawHeight.rounded()) / 2) * 2)
    return (min(maxOutputWidth, evenWidth), min(maxOutputHeight, evenHeight))
}

private func validateOutputPath(_ path: String) throws {
    let outputURL = URL(fileURLWithPath: path)
    let parentPath = outputURL.deletingLastPathComponent().path
    var isDir: ObjCBool = false
    guard FileManager.default.fileExists(atPath: parentPath, isDirectory: &isDir), isDir.boolValue else {
        throw HelperError.invalidArguments("Output parent directory does not exist: \(parentPath)")
    }

    var statBuf = stat()
    if lstat(path, &statBuf) == 0 {
        throw HelperError.invalidArguments("Output path already exists: \(path)")
    }
}

private final class OnceFlag: @unchecked Sendable {
    private let lock = NSLock()
    private var done = false

    func tryClaim() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        if done { return false }
        done = true
        return true
    }
}

private func stopStreamBounded(_ stream: SCStream, timeoutSeconds: Double = 1.0) async {
    await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
        let once = OnceFlag()
        let timerQueue = DispatchQueue(label: "local.opencode.window-capture.stop-timeout")
        let timer = DispatchSource.makeTimerSource(queue: timerQueue)
        timer.schedule(deadline: .now() + timeoutSeconds)
        timer.setEventHandler {
            if once.tryClaim() {
                continuation.resume()
            }
        }
        timer.resume()

        Task {
            try? await stream.stopCapture()
            timer.cancel()
            if once.tryClaim() {
                continuation.resume()
            }
        }
    }
}

private final class WindowStreamRecorder: NSObject, SCStreamOutput, SCStreamDelegate, @unchecked Sendable {
    private let queue = DispatchQueue(label: "local.opencode.window-capture.recorder")
    private let outputURL: URL
    private let writer: AVAssetWriter
    private let writerInput: AVAssetWriterInput
    private let adaptor: AVAssetWriterInputPixelBufferAdaptor
    private let requestedDuration: Double
    private let fps: Int
    private let frameDuration: CMTime

    private let interruptLock = NSLock()
    private var interruptedExitCode: Int32?
    private var interruptSignalCount: Int = 0

    private var startPTS: CMTime?
    private var lastWrittenPTS: CMTime = .invalid
    private var lastPixelBuffer: CVPixelBuffer?
    private var framesWritten: Int = 0
    private var recordingEnded = false
    private var sawSuspended = false
    private var handledSignalCount: Int = 0
    private var resultDelivered = false
    private var pendingResult: Result<(framesWritten: Int, actualDuration: Double), HelperError>?

    private var durationTimer: DispatchSourceTimer?
    private var startupTimer: DispatchSourceTimer?
    private var completion: ((Result<(framesWritten: Int, actualDuration: Double), HelperError>) -> Void)?

    init(
        outputURL: URL,
        width: Int,
        height: Int,
        fps: Int,
        requestedDuration: Double
    ) throws {
        self.outputURL = outputURL
        self.requestedDuration = requestedDuration
        self.fps = fps
        self.frameDuration = CMTime(seconds: 1.0 / Double(fps), preferredTimescale: mediaTimescale)

        self.writer = try AVAssetWriter(outputURL: outputURL, fileType: .mp4)
        self.writer.shouldOptimizeForNetworkUse = true

        let targetBitrate = max(1_500_000, min(20_000_000, Int(Double(width * height) * Double(fps) * 0.12)))
        let videoSettings: [String: Any] = [
            AVVideoCodecKey: AVVideoCodecType.h264,
            AVVideoWidthKey: width,
            AVVideoHeightKey: height,
            AVVideoCompressionPropertiesKey: [
                AVVideoAverageBitRateKey: targetBitrate,
                AVVideoExpectedSourceFrameRateKey: fps,
                AVVideoMaxKeyFrameIntervalKey: max(1, fps * 2),
                AVVideoProfileLevelKey: AVVideoProfileLevelH264HighAutoLevel,
            ],
        ]

        let input = AVAssetWriterInput(mediaType: .video, outputSettings: videoSettings)
        input.expectsMediaDataInRealTime = true

        let pixelBufferAttrs: [String: Any] = [
            kCVPixelBufferPixelFormatTypeKey as String: Int(kCVPixelFormatType_32BGRA),
            kCVPixelBufferWidthKey as String: width,
            kCVPixelBufferHeightKey as String: height,
        ]
        self.adaptor = AVAssetWriterInputPixelBufferAdaptor(
            assetWriterInput: input,
            sourcePixelBufferAttributes: pixelBufferAttrs
        )
        self.writerInput = input

        guard writer.canAdd(input) else {
            throw HelperError.captureFailed("AVAssetWriter could not add H.264 video input.")
        }
        writer.add(input)

        super.init()
    }

    var callbackQueue: DispatchQueue {
        queue
    }

    private func currentInterruptState() -> (exitCode: Int32?, count: Int) {
        interruptLock.lock()
        defer { interruptLock.unlock() }
        return (interruptedExitCode, interruptSignalCount)
    }

    func shouldStartCapture() -> Bool {
        currentInterruptState().exitCode == nil
    }

    private func deliverResult(_ result: Result<(framesWritten: Int, actualDuration: Double), HelperError>) {
        guard !resultDelivered else { return }
        if let finishCallback = completion {
            completion = nil
            resultDelivered = true
            finishCallback(result)
        } else if pendingResult == nil {
            pendingResult = result
        }
    }

    func beginWaiting(
        startupTimeoutSeconds: Double,
        onFinished: @escaping (Result<(framesWritten: Int, actualDuration: Double), HelperError>) -> Void
    ) {
        queue.async { [weak self] in
            guard let self else { return }
            if let result = self.pendingResult {
                self.pendingResult = nil
                self.resultDelivered = true
                onFinished(result)
                return
            }
            if self.resultDelivered {
                return
            }
            self.completion = onFinished
            if self.recordingEnded {
                return
            }

            let timer = DispatchSource.makeTimerSource(queue: self.queue)
            timer.schedule(deadline: .now() + startupTimeoutSeconds)
            timer.setEventHandler { [weak self] in
                guard let self else { return }
                if self.startPTS == nil && !self.recordingEnded {
                    let message = self.sawSuspended
                        ? "Window reported ScreenCaptureKit status 'suspended' (it is minimized, hidden, or on another Space). ScreenCaptureKit captures occluded windows on the current Space without focusing them, but minimized, hidden, or other-Space windows have no active stream surface."
                        : "No complete frames were received from the window within \(String(format: "%.1f", startupTimeoutSeconds))s (the window may be minimized, hidden, or have no rendered surface)."
                    self.finishOnQueue(overrideError: .captureFailed(message))
                }
            }
            self.startupTimer = timer
            timer.resume()
        }
    }

    func abortWithSignal(_ exitCode: Int32) {
        interruptLock.lock()
        if interruptedExitCode == nil {
            interruptedExitCode = exitCode
        }
        interruptSignalCount += 1
        let signalNumber = interruptSignalCount
        interruptLock.unlock()

        queue.async { [weak self] in
            guard let self else { return }
            if !self.recordingEnded {
                self.handledSignalCount = signalNumber
                self.finishOnQueue(overrideError: .interrupted(exitCode))
                return
            }
            if signalNumber <= self.handledSignalCount {
                return
            }
            // A signal arrived while AVAssetWriter.finishWriting or post-capture teardown is
            // already in progress. Remove any partial output file and exit promptly so
            // finalization cannot block SIGINT/SIGTERM indefinitely.
            try? FileManager.default.removeItem(atPath: self.outputURL.path)
            writeStderr(HelperError.interrupted(exitCode).formattedMessage)
            Foundation.exit(exitCode)
        }
    }

    func stream(_ stream: SCStream, didStopWithError error: any Error) {
        queue.async { [weak self] in
            guard let self, !self.recordingEnded else { return }
            if isScreenCapturePermissionError(error) {
                self.finishOnQueue(overrideError: permissionDeniedError())
            } else {
                self.finishOnQueue(overrideError: .captureFailed("ScreenCaptureKit stream stopped with error: \(error.localizedDescription)"))
            }
        }
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen else { return }
        guard !recordingEnded else { return }
        guard CMSampleBufferIsValid(sampleBuffer) else { return }

        guard let attachmentsArray = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
              let attachments = attachmentsArray.first,
              let statusRaw = attachments[.status] as? Int,
              let status = SCFrameStatus(rawValue: statusRaw) else {
            return
        }

        if status == .suspended {
            sawSuspended = true
            if startPTS != nil {
                finishOnQueue(overrideError: .captureFailed(
                    "Window became suspended during recording (it was minimized, hidden, or moved to another Space). Cancelled incomplete recording."
                ))
            }
            return
        }
        guard status == .complete else {
            return
        }

        guard let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else {
            return
        }

        let rawPTS = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)
        guard rawPTS.isValid && rawPTS.isNumeric else {
            return
        }

        if startPTS == nil {
            guard writer.startWriting() else {
                let detail = writer.error?.localizedDescription ?? "unknown AVAssetWriter start error"
                finishOnQueue(overrideError: .captureFailed("Failed to start MP4 writer: \(detail)"))
                return
            }
            writer.startSession(atSourceTime: .zero)
            startPTS = rawPTS
            startupTimer?.cancel()
            startupTimer = nil

            let timer = DispatchSource.makeTimerSource(queue: queue)
            timer.schedule(deadline: .now() + requestedDuration)
            timer.setEventHandler { [weak self] in
                self?.finishOnQueue(overrideError: nil)
            }
            durationTimer = timer
            timer.resume()
        }

        guard let originPTS = startPTS else { return }
        let rawRelPTS = CMTimeSubtract(rawPTS, originPTS)
        var relPTS = CMTimeConvertScale(rawRelPTS, timescale: mediaTimescale, method: .default)
        if CMTimeCompare(relPTS, .zero) < 0 {
            relPTS = .zero
        }

        if lastWrittenPTS.isValid && CMTimeCompare(relPTS, lastWrittenPTS) <= 0 {
            return
        }

        let targetEnd = CMTime(seconds: requestedDuration, preferredTimescale: mediaTimescale)
        if CMTimeCompare(relPTS, targetEnd) >= 0 {
            finishOnQueue(overrideError: nil)
            return
        }

        guard writerInput.isReadyForMoreMediaData else {
            return
        }

        if adaptor.append(pixelBuffer, withPresentationTime: relPTS) {
            lastWrittenPTS = relPTS
            lastPixelBuffer = pixelBuffer
            framesWritten += 1
        } else if let error = writer.error {
            finishOnQueue(overrideError: .captureFailed("Failed to append video frame: \(error.localizedDescription)"))
        }
    }

    private func finishOnQueue(overrideError: HelperError?) {
        guard !recordingEnded else { return }
        recordingEnded = true

        startupTimer?.cancel()
        startupTimer = nil
        durationTimer?.cancel()
        durationTimer = nil

        if let error = overrideError {
            lastPixelBuffer = nil
            if writer.status == .writing {
                writer.cancelWriting()
            }
            deliverResult(.failure(error))
            return
        }

        guard startPTS != nil, framesWritten > 0, lastWrittenPTS.isValid else {
            lastPixelBuffer = nil
            if writer.status == .writing {
                writer.cancelWriting()
            }
            deliverResult(.failure(.captureFailed("No complete video frames were written.")))
            return
        }

        let targetEnd = CMTime(seconds: requestedDuration, preferredTimescale: mediaTimescale)
        let tailPTS = CMTimeSubtract(targetEnd, frameDuration)
        // ScreenCaptureKit is event-driven and may emit only one frame for a static window.
        // Duplicate the last frame near the target end so the resulting MP4 has full playable duration.
        if let buffer = lastPixelBuffer, CMTimeCompare(tailPTS, lastWrittenPTS) > 0 {
            var waitedMs = 0
            while !writerInput.isReadyForMoreMediaData && waitedMs < 500 && currentInterruptState().exitCode == nil {
                Thread.sleep(forTimeInterval: 0.01)
                waitedMs += 10
            }
            let interrupt = currentInterruptState()
            if let exitCode = interrupt.exitCode {
                handledSignalCount = interrupt.count
                lastPixelBuffer = nil
                if writer.status == .writing {
                    writer.cancelWriting()
                }
                deliverResult(.failure(.interrupted(exitCode)))
                return
            }
            if writerInput.isReadyForMoreMediaData, adaptor.append(buffer, withPresentationTime: tailPTS) {
                lastWrittenPTS = tailPTS
                framesWritten += 1
            }
        }

        let preFinalizeInterrupt = currentInterruptState()
        if let exitCode = preFinalizeInterrupt.exitCode {
            handledSignalCount = preFinalizeInterrupt.count
            lastPixelBuffer = nil
            if writer.status == .writing {
                writer.cancelWriting()
            }
            deliverResult(.failure(.interrupted(exitCode)))
            return
        }

        lastPixelBuffer = nil
        let sessionEnd = CMTimeMaximum(targetEnd, CMTimeAdd(lastWrittenPTS, frameDuration))
        writerInput.markAsFinished()
        writer.endSession(atSourceTime: sessionEnd)

        let writtenCount = framesWritten
        let durationSeconds = max(frameDuration.seconds, sessionEnd.seconds)
        writer.finishWriting { [self, writer] in
            let result: Result<(framesWritten: Int, actualDuration: Double), HelperError>
            if writer.status == .completed {
                result = .success((framesWritten: writtenCount, actualDuration: durationSeconds))
            } else {
                let detail = writer.error?.localizedDescription ?? "unknown AVAssetWriter finalization error"
                result = .failure(.captureFailed("Failed to finalize MP4 file: \(detail)"))
            }
            self.queue.async {
                self.deliverResult(result)
            }
        }
    }
}

private func runRecord(_ config: RecordConfig) async throws -> RecordResult {
    try validateOutputPath(config.outputPath)
    let content = try await fetchShareableContent()

    guard let window = content.windows.first(where: { $0.windowID == config.windowID }) else {
        throw HelperError.windowNotFound("Window ID \(config.windowID) was not found or is not capturable.")
    }
    guard window.frame.width > 0 && window.frame.height > 0 else {
        throw HelperError.captureFailed("Window ID \(config.windowID) has non-positive frame dimensions.")
    }

    let dimensions = computeEvenPixelDimensions(frame: window.frame, scale: config.scale)
    let outputURL = URL(fileURLWithPath: config.outputPath)

    let filter = SCContentFilter(desktopIndependentWindow: window)
    let streamConfig = SCStreamConfiguration()
    streamConfig.width = dimensions.width
    streamConfig.height = dimensions.height
    streamConfig.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(config.fps))
    streamConfig.showsCursor = config.showsCursor
    streamConfig.pixelFormat = kCVPixelFormatType_32BGRA
    streamConfig.queueDepth = 6
    streamConfig.scalesToFit = true
    if #available(macOS 13.0, *) {
        streamConfig.capturesAudio = false
    }

    let recorder = try WindowStreamRecorder(
        outputURL: outputURL,
        width: dimensions.width,
        height: dimensions.height,
        fps: config.fps,
        requestedDuration: config.duration
    )

    let stream = SCStream(filter: filter, configuration: streamConfig, delegate: recorder)
    do {
        try stream.addStreamOutput(recorder, type: .screen, sampleHandlerQueue: recorder.callbackQueue)
    } catch {
        throw HelperError.captureFailed("Failed to attach ScreenCaptureKit output: \(error.localizedDescription)")
    }

    // Intercept SIGINT/SIGTERM cleanly so SCStream stops and incomplete output is removed.
    signal(SIGINT, SIG_IGN)
    signal(SIGTERM, SIG_IGN)
    let signalQueue = DispatchQueue(label: "local.opencode.window-capture.signals")
    let sigIntSource = DispatchSource.makeSignalSource(signal: SIGINT, queue: signalQueue)
    let sigTermSource = DispatchSource.makeSignalSource(signal: SIGTERM, queue: signalQueue)
    sigIntSource.setEventHandler {
        recorder.abortWithSignal(ExitCode.sigInt.rawValue)
    }
    sigTermSource.setEventHandler {
        recorder.abortWithSignal(ExitCode.sigTerm.rawValue)
    }
    sigIntSource.resume()
    sigTermSource.resume()

    defer {
        sigIntSource.cancel()
        sigTermSource.cancel()
        signal(SIGINT, SIG_DFL)
        signal(SIGTERM, SIG_DFL)
    }

    do {
        let outcome: (framesWritten: Int, actualDuration: Double) = try await withCheckedThrowingContinuation { continuation in
            let startupTimeout = max(3.0, min(10.0, config.duration + 2.0))
            recorder.beginWaiting(startupTimeoutSeconds: startupTimeout) { result in
                continuation.resume(with: result)
            }
            Task {
                guard recorder.shouldStartCapture() else { return }
                do {
                    try await stream.startCapture()
                } catch {
                    recorder.stream(stream, didStopWithError: error)
                }
            }
        }

        await stopStreamBounded(stream)

        let attrs = try FileManager.default.attributesOfItem(atPath: config.outputPath)
        let bytes = (attrs[.size] as? NSNumber)?.int64Value ?? 0
        guard bytes > 0 else {
            throw HelperError.captureFailed("Recorded MP4 file is empty.")
        }

        let ownerName = window.owningApplication?.applicationName ?? ""
        let title = window.title ?? ""
        return RecordResult(
            windowID: window.windowID,
            ownerName: ownerName,
            title: title,
            output: config.outputPath,
            width: dimensions.width,
            height: dimensions.height,
            fps: config.fps,
            requestedDuration: config.duration,
            actualDuration: (outcome.actualDuration * 1000.0).rounded() / 1000.0,
            framesWritten: outcome.framesWritten,
            bytes: bytes
        )
    } catch {
        await stopStreamBounded(stream)
        try? FileManager.default.removeItem(atPath: config.outputPath)
        throw error
    }
}

@main
struct DarwinWindowCaptureCLI {
    static func main() async {
        // Initialize the CoreGraphics WindowServer connection before using
        // ScreenCaptureKit streams in a command-line binary (prevents CGS_REQUIRE_INIT).
        _ = CGMainDisplayID()

        do {
            let command = try parseArguments(CommandLine.arguments)
            switch command {
            case .checkPermission:
                let granted = CGPreflightScreenCaptureAccess()
                try writeJSON(PermissionResult(granted: granted))

            case .list:
                let content = try await fetchShareableContent()
                let windows = content.windows
                    .filter(isCapturableAppWindow)
                    .map(toWindowInfo)
                    .sorted { lhs, rhs in
                        let ownerCmp = lhs.ownerName.localizedCaseInsensitiveCompare(rhs.ownerName)
                        if ownerCmp != .orderedSame {
                            return ownerCmp == .orderedAscending
                        }
                        let titleCmp = lhs.title.localizedCaseInsensitiveCompare(rhs.title)
                        if titleCmp != .orderedSame {
                            return titleCmp == .orderedAscending
                        }
                        return lhs.windowID < rhs.windowID
                    }
                try writeJSON(windows)

            case .record(let config):
                let summary = try await runRecord(config)
                try writeJSON(summary)
            }
        } catch let error as HelperError {
            writeStderr(error.formattedMessage)
            Foundation.exit(error.exitCode)
        } catch {
            writeStderr("CAPTURE_FAILED: \(error.localizedDescription)")
            Foundation.exit(ExitCode.failure.rawValue)
        }
    }
}
