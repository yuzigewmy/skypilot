#!/usr/bin/env swift
import AppKit
import CoreGraphics
import Foundation
import ImageIO
import Metal

struct OrbUniforms {
    var time: Float
    var speechLevel: Float
    var workingAmount: Float
    var resolution: SIMD2<Float>
}

let scriptURL = URL(fileURLWithPath: CommandLine.arguments[0]).standardizedFileURL
let macosRoot = scriptURL.deletingLastPathComponent().deletingLastPathComponent()
let metalURL = macosRoot.appendingPathComponent("Resources/BlossomOrb.metal")
let icnsOutputURL = macosRoot.appendingPathComponent("Resources/SkyPilot.icns")
let previewOutputPath = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : nil

guard let device = MTLCreateSystemDefaultDevice(),
      let queue = device.makeCommandQueue()
else {
    fputs("error: Metal device unavailable for icon generation\n", stderr)
    exit(1)
}

let shaderSource = try String(contentsOf: metalURL, encoding: .utf8)
let library = try device.makeLibrary(source: shaderSource, options: nil)
guard let vertexFn = library.makeFunction(name: "blossomOrbVertex"),
      let fragmentFn = library.makeFunction(name: "blossomOrbFragment")
else {
    fputs("error: Missing Metal functions in BlossomOrb.metal\n", stderr)
    exit(1)
}

let pipeDesc = MTLRenderPipelineDescriptor()
pipeDesc.vertexFunction = vertexFn
pipeDesc.fragmentFunction = fragmentFn
pipeDesc.colorAttachments[0].pixelFormat = .rgba8Unorm
pipeDesc.colorAttachments[0].isBlendingEnabled = true
pipeDesc.colorAttachments[0].sourceRGBBlendFactor = .one
pipeDesc.colorAttachments[0].destinationRGBBlendFactor = .oneMinusSourceAlpha
pipeDesc.colorAttachments[0].sourceAlphaBlendFactor = .one
pipeDesc.colorAttachments[0].destinationAlphaBlendFactor = .oneMinusSourceAlpha
let pipeline = try device.makeRenderPipelineState(descriptor: pipeDesc)

func renderOrbCGImage(sizePx: Int, time: Float, speech: Float, working: Float) -> CGImage {
    let texDesc = MTLTextureDescriptor.texture2DDescriptor(
        pixelFormat: .rgba8Unorm,
        width: sizePx,
        height: sizePx,
        mipmapped: false
    )
    texDesc.usage = [.renderTarget, .shaderRead]
    texDesc.storageMode = .shared
    let texture = device.makeTexture(descriptor: texDesc)!

    let pass = MTLRenderPassDescriptor()
    pass.colorAttachments[0].texture = texture
    pass.colorAttachments[0].loadAction = .clear
    pass.colorAttachments[0].storeAction = .store
    pass.colorAttachments[0].clearColor = MTLClearColor(red: 0, green: 0, blue: 0, alpha: 0)

    let cmd = queue.makeCommandBuffer()!
    let enc = cmd.makeRenderCommandEncoder(descriptor: pass)!
    var uniforms = OrbUniforms(
        time: time,
        speechLevel: speech,
        workingAmount: working,
        resolution: SIMD2<Float>(Float(sizePx), Float(sizePx))
    )
    enc.setRenderPipelineState(pipeline)
    enc.setFragmentBytes(&uniforms, length: MemoryLayout<OrbUniforms>.stride, index: 0)
    enc.drawPrimitives(type: .triangle, vertexStart: 0, vertexCount: 3)
    enc.endEncoding()
    cmd.commit()
    cmd.waitUntilCompleted()

    let bytesPerRow = sizePx * 4
    var rawBytes = [UInt8](repeating: 0, count: bytesPerRow * sizePx)
    texture.getBytes(
        &rawBytes,
        bytesPerRow: bytesPerRow,
        from: MTLRegionMake2D(0, 0, sizePx, sizePx),
        mipmapLevel: 0
    )

    let colorSpace = CGColorSpace(name: CGColorSpace.sRGB)!
    let provider = CGDataProvider(data: Data(rawBytes) as CFData)!
    return CGImage(
        width: sizePx,
        height: sizePx,
        bitsPerComponent: 8,
        bitsPerPixel: 32,
        bytesPerRow: bytesPerRow,
        space: colorSpace,
        bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.premultipliedLast.rawValue),
        provider: provider,
        decode: nil,
        shouldInterpolate: true,
        intent: .defaultIntent
    )!
}

func makeContinuousSquirclePath(in rect: CGRect, cornerRadius: CGFloat) -> CGPath {
    let bezier = NSBezierPath(roundedRect: rect, xRadius: cornerRadius, yRadius: cornerRadius)
    let cgPath = CGMutablePath()
    var points = [NSPoint](repeating: .zero, count: 3)
    for idx in 0..<bezier.elementCount {
        let kind = bezier.element(at: idx, associatedPoints: &points)
        switch kind {
        case .moveTo:
            cgPath.move(to: points[0])
        case .lineTo:
            cgPath.addLine(to: points[0])
        case .curveTo, .cubicCurveTo:
            cgPath.addCurve(to: points[2], control1: points[0], control2: points[1])
        case .quadraticCurveTo:
            cgPath.addQuadCurve(to: points[1], control: points[0])
        case .closePath:
            cgPath.closeSubpath()
        @unknown default:
            break
        }
    }
    return cgPath
}

func renderMasterAppIcon(sizePx: Int) -> CGImage {
    let colorSpace = CGColorSpace(name: CGColorSpace.sRGB)!
    let ctx = CGContext(
        data: nil,
        width: sizePx,
        height: sizePx,
        bitsPerComponent: 8,
        bytesPerRow: sizePx * 4,
        space: colorSpace,
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    )!
    ctx.interpolationQuality = .high
    ctx.setAllowsAntialiasing(true)
    ctx.setShouldAntialias(true)

    let S = CGFloat(sizePx)
    // Apple HIG macOS app icon safe squircle inset (~824 / 1024 = 0.8047)
    let pad = S * (100.0 / 1024.0)
    let cardRect = CGRect(x: pad, y: pad, width: S - 2 * pad, height: S - 2 * pad)
    let cornerR = cardRect.width * 0.225
    let squircle = makeContinuousSquirclePath(in: cardRect, cornerRadius: cornerR)

    // Subtle macOS icon drop shadow
    ctx.saveGState()
    ctx.setShadow(
        offset: CGSize(width: 0, height: -S * 0.016),
        blur: S * 0.036,
        color: CGColor(srgbRed: 0.02, green: 0.03, blue: 0.10, alpha: 0.52)
    )
    ctx.addPath(squircle)
    ctx.setFillColor(CGColor(srgbRed: 0.055, green: 0.068, blue: 0.165, alpha: 1.0))
    ctx.fillPath()
    ctx.restoreGState()

    // Clip interior to squircle and paint deep Agnes Indigo-Obsidian radial backdrop
    ctx.saveGState()
    ctx.addPath(squircle)
    ctx.clip()

    let gradColors = [
        CGColor(srgbRed: 0.145, green: 0.180, blue: 0.435, alpha: 1.0), // Top-left luminous indigo glow
        CGColor(srgbRed: 0.070, green: 0.084, blue: 0.215, alpha: 1.0), // Agnes indigo-950 mid
        CGColor(srgbRed: 0.038, green: 0.045, blue: 0.118, alpha: 1.0)  // Deep obsidian base
    ] as CFArray
    let gradLocs: [CGFloat] = [0.0, 0.58, 1.0]
    let gradient = CGGradient(colorsSpace: colorSpace, colors: gradColors, locations: gradLocs)!
    ctx.drawRadialGradient(
        gradient,
        startCenter: CGPoint(x: S * 0.36, y: S * 0.68),
        startRadius: S * 0.04,
        endCenter: CGPoint(x: S * 0.50, y: S * 0.48),
        endRadius: cardRect.width * 0.78,
        options: [.drawsBeforeStartLocation, .drawsAfterEndLocation]
    )

    // Render hero Agnes Astral Metal Orb centered inside squircle
    let orbRenderPx = max(256, Int((cardRect.width * 0.94).rounded()))
    let orbCG = renderOrbCGImage(sizePx: orbRenderPx, time: 1.18, speech: 0.24, working: 0.20)
    let orbDrawW = cardRect.width * 0.93
    let orbRect = CGRect(
        x: cardRect.midX - orbDrawW * 0.5,
        y: cardRect.midY - orbDrawW * 0.5,
        width: orbDrawW,
        height: orbDrawW
    )
    ctx.draw(orbCG, in: orbRect)
    ctx.restoreGState()

    // Crisp inner glass rim border (#6983FC at subtle alpha)
    ctx.saveGState()
    ctx.addPath(squircle)
    ctx.setLineWidth(max(1.0, S * 0.0045))
    ctx.setStrokeColor(CGColor(srgbRed: 0.45, green: 0.56, blue: 1.0, alpha: 0.32))
    ctx.strokePath()
    ctx.restoreGState()

    return ctx.makeImage()!
}

func writePNG(_ image: CGImage, to url: URL) throws {
    guard let dest = CGImageDestinationCreateWithURL(url as CFURL, "public.png" as CFString, 1, nil) else {
        throw NSError(domain: "IconGen", code: 1)
    }
    CGImageDestinationAddImage(dest, image, nil)
    guard CGImageDestinationFinalize(dest) else {
        throw NSError(domain: "IconGen", code: 2)
    }
}

let tempDir = URL(fileURLWithPath: NSTemporaryDirectory())
    .appendingPathComponent("skypilot_agnes_icon_\(ProcessInfo.processInfo.processIdentifier)")
let iconsetDir = tempDir.appendingPathComponent("SkyPilot.iconset")
try FileManager.default.createDirectory(at: iconsetDir, withIntermediateDirectories: true)
defer { try? FileManager.default.removeItem(at: tempDir) }

let master1024 = renderMasterAppIcon(sizePx: 1024)
let specs: [(String, Int)] = [
    ("icon_16x16.png", 16),
    ("icon_16x16@2x.png", 32),
    ("icon_32x32.png", 32),
    ("icon_32x32@2x.png", 64),
    ("icon_128x128.png", 128),
    ("icon_128x128@2x.png", 256),
    ("icon_256x256.png", 256),
    ("icon_256x256@2x.png", 512),
    ("icon_512x512.png", 512),
    ("icon_512x512@2x.png", 1024)
]

let sRGB = CGColorSpace(name: CGColorSpace.sRGB)!
for (filename, px) in specs {
    let img: CGImage
    if px == 1024 {
        img = master1024
    } else {
        let c = CGContext(
            data: nil,
            width: px,
            height: px,
            bitsPerComponent: 8,
            bytesPerRow: px * 4,
            space: sRGB,
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        )!
        c.interpolationQuality = .high
        c.draw(master1024, in: CGRect(x: 0, y: 0, width: px, height: px))
        img = c.makeImage()!
    }
    try writePNG(img, to: iconsetDir.appendingPathComponent(filename))
}

let iconutil = Process()
iconutil.executableURL = URL(fileURLWithPath: "/usr/bin/iconutil")
iconutil.arguments = ["-c", "icns", iconsetDir.path, "-o", icnsOutputURL.path]
try iconutil.run()
iconutil.waitUntilExit()
guard iconutil.terminationStatus == 0 else {
    fputs("error: iconutil failed with status \(iconutil.terminationStatus)\n", stderr)
    exit(iconutil.terminationStatus)
}
print("Generated \(icnsOutputURL.path)")

if let previewOutputPath {
    let W = 1520, H = 460
    let ctx = CGContext(
        data: nil,
        width: W,
        height: H,
        bitsPerComponent: 8,
        bytesPerRow: W * 4,
        space: sRGB,
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    )!
    ctx.interpolationQuality = .high
    ctx.setFillColor(CGColor(srgbRed: 0.055, green: 0.062, blue: 0.095, alpha: 1.0))
    ctx.fill(CGRect(x: 0, y: 0, width: W, height: H))

    // Card 1: 1024x1024 macOS Squircle App Icon
    ctx.draw(master1024, in: CGRect(x: 36, y: 92, width: 310, height: 310))

    // Cards 2..4: Live Metal Dynamic States (Idle Breathing, Voice Speaking, Active Working)
    let states: [(Float, Float, Float, CGFloat)] = [
        (0.8, 0.04, 0.0, 404),   // Idle Breathing
        (2.3, 0.88, 0.25, 772),  // Voice Speaking / Listening
        (4.1, 0.35, 1.00, 1140)  // Working / Executing
    ]
    for (t, sp, wk, ox) in states {
        let panelRect = CGRect(x: ox + 20, y: 106, width: 282, height: 282)
        let panelPath = makeContinuousSquirclePath(in: panelRect, cornerRadius: 56)
        ctx.saveGState()
        ctx.addPath(panelPath)
        ctx.setFillColor(CGColor(srgbRed: 0.082, green: 0.092, blue: 0.145, alpha: 1.0))
        ctx.fillPath()
        ctx.setLineWidth(1.5)
        ctx.setStrokeColor(CGColor(srgbRed: 0.42, green: 0.52, blue: 0.98, alpha: 0.22))
        ctx.addPath(panelPath)
        ctx.strokePath()
        ctx.restoreGState()

        let orbImg = renderOrbCGImage(sizePx: 512, time: t, speech: sp, working: wk)
        ctx.draw(orbImg, in: CGRect(x: ox + 31, y: 117, width: 260, height: 260))
    }

    // Labels under each tile
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = NSGraphicsContext(cgContext: ctx, flipped: false)
    let attrsTitle: [NSAttributedString.Key: Any] = [
        .font: NSFont.systemFont(ofSize: 16, weight: .semibold),
        .foregroundColor: NSColor(srgbRed: 0.92, green: 0.94, blue: 1.0, alpha: 0.96)
    ]
    let attrsSub: [NSAttributedString.Key: Any] = [
        .font: NSFont.systemFont(ofSize: 12.5, weight: .regular),
        .foregroundColor: NSColor(srgbRed: 0.62, green: 0.68, blue: 0.86, alpha: 0.90)
    ]
    let labels: [(String, String, CGFloat)] = [
        ("App Icon (.icns)", "macOS Squircle · 16px–1024px", 36),
        ("Idle · 静息呼吸态", "缓慢极光流转 + 顶部圆点微悬浮", 404),
        ("Speaking · 实时语音律动态", "随语音频谱扩张 + 星芒泛光脉冲", 772),
        ("Working · 任务执行态", "流速提速 + 外圈轨道光弧巡航", 1140)
    ]
    for (title, sub, ox) in labels {
        let style = NSMutableParagraphStyle()
        style.alignment = .center
        var tAttr = attrsTitle; tAttr[.paragraphStyle] = style
        var sAttr = attrsSub; sAttr[.paragraphStyle] = style
        (title as NSString).draw(in: CGRect(x: ox, y: 48, width: 322, height: 24), withAttributes: tAttr)
        (sub as NSString).draw(in: CGRect(x: ox, y: 24, width: 322, height: 20), withAttributes: sAttr)
    }
    NSGraphicsContext.restoreGraphicsState()

    try writePNG(ctx.makeImage()!, to: URL(fileURLWithPath: previewOutputPath))
    print("Generated preview \(previewOutputPath)")
}
