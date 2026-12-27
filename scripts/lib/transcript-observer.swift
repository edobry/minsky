// macOS-only control for verify-cockpit-memory --notification-probe.
// A separate process watches the generated files via vnode and the directory
// via FSEvents. Only event times and file indexes leave the observer.
import Darwin
import Foundation
import CoreServices

let files = Array(CommandLine.arguments.dropFirst())
guard let first = files.first else { exit(2) }
let directory = URL(fileURLWithPath: first).deletingLastPathComponent().path
func report(_ kind: String, _ index: Int) {
    print("\(Int(Date().timeIntervalSince1970 * 1000)) \(index) \(kind)")
    fflush(stdout)
}
let sources = files.enumerated().map { index, path -> DispatchSourceFileSystemObject in
    let fd = open(path, O_EVTONLY)
    guard fd >= 0 else { exit(3) }
    let source = DispatchSource.makeFileSystemObjectSource(
        fileDescriptor: fd, eventMask: [.write, .extend], queue: .main)
    source.setEventHandler { report("vnode", index) }
    source.setCancelHandler { close(fd) }
    source.resume()
    return source
}
let flags = FSEventStreamCreateFlags(kFSEventStreamCreateFlagFileEvents |
    kFSEventStreamCreateFlagNoDefer)
guard let stream = FSEventStreamCreate(nil, { _, _, count, raw, _, _ in
    let paths = raw.assumingMemoryBound(to: UnsafePointer<CChar>.self)
    for n in 0..<count {
        let name = URL(fileURLWithPath: String(cString: paths[n])).lastPathComponent
        if let index = files.firstIndex(where: { $0.hasSuffix("/" + name) }) {
            report("stream", index)
        } else {
            report("directory", -1)
        }
    }
}, nil, [directory] as CFArray, FSEventStreamEventId(kFSEventStreamEventIdSinceNow),
    0.05, flags) else { exit(4) }
FSEventStreamSetDispatchQueue(stream, DispatchQueue.main)
guard FSEventStreamStart(stream) else { exit(5) }
report("ready", -1)
dispatchMain()
