// OCR every .jpg in a folder with macOS Vision (Vietnamese) and print "file<TAB>text".
// swiftc -O ocr.swift -o ocr && ./ocr <dir> [lang]
import Foundation
import Vision

let dir = CommandLine.arguments[1]
let lang = CommandLine.arguments.count > 2 ? CommandLine.arguments[2] : "vi-VT"
let files = try! FileManager.default.contentsOfDirectory(atPath: dir)
	.filter { $0.hasSuffix(".jpg") }.sorted()
for f in files {
	let req = VNRecognizeTextRequest()
	req.recognitionLevel = .accurate
	req.recognitionLanguages = [lang]
	req.usesLanguageCorrection = true
	try? VNImageRequestHandler(url: URL(fileURLWithPath: dir + "/" + f)).perform([req])
	let text = (req.results ?? []).compactMap { $0.topCandidates(1).first?.string }.joined(separator: " ")
	print("\(f)\t\(text)")
}
