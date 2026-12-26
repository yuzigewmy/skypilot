import AppKit
import Foundation
import Metal
import QuartzCore
import SkyPilotProtocol

/// Memory-aligned Metal uniform block matching `struct BlossomOrbUniforms` in `BlossomOrb.metal` (24 bytes).
public struct BlossomOrbUniforms: Sendable, Equatable {
    public var time: Float
    public var speechLevel: Float
    public var workingAmount: Float
    public var resolution: SIMD2<Float>

    public init(
        time: Float,
        speechLevel: Float,
        workingAmount: Float,
        resolution: SIMD2<Float>
    ) {
        self.time = time
        self.speechLevel = speechLevel
        self.workingAmount = workingAmount
        self.resolution = resolution
    }
}

@MainActor
private final class OrbDisplayLinkProxy: NSObject, @preconcurrency CAMetalDisplayLinkDelegate {
    weak var owner: BlossomOrbView?

    func metalDisplayLink(_ link: CAMetalDisplayLink, needsUpdate update: CAMetalDisplayLink.Update) {
        guard let owner else {
            link.invalidate()
            return
        }
        owner.stepAnimation(update)
    }
}

/// Agnes Astral Metal glass orb with embedded calligraphic "A/i" brand mark driven by real-time
/// `SpeechEnvelopeFFT` energy and `InteractionStatus`. Loads `BlossomOrb.metal` from `Bundle.main`
/// inside `SkyPilot.app` and seamlessly falls back to `embeddedMetalSource` under `swift run` / `swift test`.
@MainActor
public final class BlossomOrbView: NSView {
    public nonisolated static let embeddedMetalSource: String = #"""
    #include <metal_stdlib>
    using namespace metal;

    struct BlossomOrbUniforms {
        float time;
        float speechLevel;
        float workingAmount;
        float2 resolution;
    };

    struct OrbVertexOut {
        float4 position [[position]];
        float2 uv;
    };

    vertex OrbVertexOut blossomOrbVertex(uint vertexID [[vertex_id]]) {
        // Fullscreen clip-space triangle covering [-1, 1]^2 without a vertex buffer.
        float2 positions[3] = {
            float2(-1.0, -1.0),
            float2( 3.0, -1.0),
            float2(-1.0,  3.0)
        };
        float2 pos = positions[min(vertexID, 2u)];

        OrbVertexOut out;
        out.position = float4(pos, 0.0, 1.0);
        out.uv = pos * 0.5 + 0.5;
        return out;
    }

    static inline float agnesTaperedSegmentSDF(float2 p, float2 a, float2 b, float ra, float rb) {
        float2 v = b - a;
        float2 w = p - a;
        float h = clamp(dot(w, v) / max(dot(v, v), 1e-6), 0.0, 1.0);
        float r = mix(ra, rb, h);
        return length(w - v * h) - r;
    }

    static inline float agnesQuadraticStrokeSDF(
        float2 p,
        float2 p0,
        float2 p1,
        float2 p2,
        float r0,
        float r1,
        float r2
    ) {
        constexpr int kSteps = 10;
        float d = 1e5;
        float2 prevPt = p0;
        float prevR = r0;
        for (int i = 1; i <= kSteps; ++i) {
            float t = float(i) / float(kSteps);
            float omt = 1.0 - t;
            float2 pt = (omt * omt) * p0 + (2.0 * omt * t) * p1 + (t * t) * p2;
            float r = (omt * omt) * r0 + (2.0 * omt * t) * r1 + (t * t) * r2;
            d = min(d, agnesTaperedSegmentSDF(p, prevPt, pt, prevR, r));
            prevPt = pt;
            prevR = r;
        }
        return d;
    }

    static inline float agnesSmoothMin(float a, float b, float k) {
        float h = max(k - abs(a - b), 0.0) / max(k, 1e-5);
        return min(a, b) - h * h * k * 0.25;
    }

    static inline float3 agnesMarkSDF(float2 q, float t, float speech, float working) {
        float2 sweepA0 = float2( 0.2707,  0.1517);
        float2 sweepA1 = float2( 0.1103, -0.1069);
        float2 sweepA2 = float2(-0.1690, -0.3345);

        float2 sweepB1 = float2(-0.3552, -0.4000);
        float2 sweepB2 = float2(-0.4172, -0.1966);

        float dSweep1 = agnesQuadraticStrokeSDF(q, sweepA0, sweepA1, sweepA2, 0.0397, 0.0621, 0.0862);
        float dSweep2 = agnesQuadraticStrokeSDF(q, sweepA2, sweepB1, sweepB2, 0.0862, 0.0707, 0.0065);
        float dSweep = agnesSmoothMin(dSweep1, dSweep2, 0.021);

        float dApex = agnesTaperedSegmentSDF(q, float2(0.2690, 0.1517), float2(0.3172, 0.1483), 0.0379, 0.0345);
        float dStem = agnesTaperedSegmentSDF(q, float2(0.3190, 0.1483), float2(0.2569, -0.3966), 0.0310, 0.0325);

        float2 bar0 = float2(0.1460, -0.2103);
        float2 bar1 = float2(0.2707, -0.2362);
        float2 bar2 = float2(0.4190, -0.1793);
        float flareBoost = 1.0 + 0.12 * speech + 0.08 * working * (0.5 + 0.5 * sin(t * 5.2));
        float dBar = agnesQuadraticStrokeSDF(q, bar0, bar1, bar2, 0.0075, 0.0410 * flareBoost, 0.0075);

        float dBody = min(min(dSweep, dApex), agnesSmoothMin(dStem, dBar, 0.038));

        float2 dotBase = float2(0.2940, 0.3560);
        float dotBob = 0.016 * sin(t * 2.6 + 0.5) + 0.026 * speech;
        float2 dotOrbit = working * 0.015 * float2(cos(t * 3.8), sin(t * 3.8));
        float2 dotCenter = dotBase + float2(0.0, dotBob) + dotOrbit;
        float dotRadius = 0.0767 * (1.0 + 0.14 * speech + 0.05 * working * (0.5 + 0.5 * cos(t * 4.6)));
        float dDot = length(q - dotCenter) - dotRadius;

        float crossbarDist = length(q - float2(0.276, -0.215));
        return float3(dBody, dDot, crossbarDist);
    }

    fragment float4 blossomOrbFragment(
        OrbVertexOut in [[stage_in]],
        constant BlossomOrbUniforms &u [[buffer(0)]]
    ) {
        float2 res = max(u.resolution, float2(1.0, 1.0));
        float minDim = min(res.x, res.y);
        float2 p = ((in.uv * res) - 0.5 * res) / (0.5 * minDim);

        float speech = clamp(u.speechLevel, 0.0, 1.0);
        float working = clamp(u.workingAmount, 0.0, 1.0);
        float t = u.time;

        float r = length(p);
        float theta = atan2(p.y, p.x);

        float spinRate = mix(0.65, 1.90, working);
        float breath = 0.026 * sin(t * 2.1) + 0.082 * speech;
        float petalPrimary = cos(6.0 * theta - t * spinRate * 1.35);
        float petalSecondary = sin(4.0 * theta + t * spinRate * 0.95 + 1.1);
        float petalEnvelope = (0.038 + 0.108 * speech + 0.034 * working) * petalPrimary
                            + (0.020 + 0.052 * speech) * petalSecondary;

        float orbRadius = clamp(0.69 + breath + petalEnvelope, 0.36, 0.94);

        float edgeSoftness = max(2.2 / minDim, 0.020);
        float bodyMask = 1.0 - smoothstep(orbRadius - edgeSoftness, orbRadius + edgeSoftness, r);
        float haloMask = exp(-max(0.0, r - orbRadius * 0.72) * (4.3 - 1.3 * speech))
                       * (0.28 + 0.44 * speech + 0.12 * working);

        float normR = clamp(r / max(orbRadius, 0.001), 0.0, 1.0);
        float z = sqrt(max(0.0, 1.0 - normR * normR));
        float fresnel = pow(1.0 - z, 2.35);

        float swirlAngle = theta + (1.0 - normR) * (1.35 + 1.25 * working) - t * spinRate;
        float radialCausticFade = smoothstep(0.10, 0.48, normR);
        float plasmaWave = 0.5 + 0.5 * radialCausticFade * sin(5.0 * swirlAngle + normR * 4.8 - t * 2.2);
        float corePulse = exp(-normR * normR * (3.1 - 0.95 * speech));

        float3 agnesAbyss      = float3(0.055, 0.070, 0.210);
        float3 agnesRoyal      = float3(0.185, 0.270, 0.680);
        float3 agnesElectric   = float3(0.369, 0.341, 0.996);
        float3 agnesPeriwinkle = float3(0.412, 0.514, 0.988);
        float3 agnesActiveIris = float3(0.640, 0.420, 1.000);

        float3 basePalette = mix(agnesAbyss, agnesRoyal, 0.32 + 0.68 * plasmaWave);
        basePalette = mix(basePalette, agnesElectric, 0.50 * (0.5 + 0.5 * radialCausticFade * petalPrimary));
        basePalette = mix(basePalette, agnesPeriwinkle, 0.38 * fresnel + 0.18 * speech * plasmaWave);
        basePalette = mix(basePalette, agnesActiveIris, clamp(0.32 * working + 0.34 * speech * plasmaWave, 0.0, 0.78));

        float orbitArc = pow(0.5 + 0.5 * cos(theta - t * 3.2), 5.0) * smoothstep(0.52, 0.98, normR) * working;

        float2 lightDir = normalize(float2(-0.48, 0.62));
        float specDot = max(0.0, dot(p / max(orbRadius, 0.001), lightDir) * 0.65 + z * 0.55);
        float specular = pow(specDot, 12.0) * 0.40;

        float3 interiorColor = basePalette * (0.74 + 0.44 * corePulse)
                             + float3(0.68, 0.80, 1.00) * (fresnel * (0.72 + 0.38 * speech) + specular + 0.52 * orbitArc)
                             + float3(0.44, 0.62, 1.00) * (corePulse * (0.42 + 0.22 * speech));

        float glyphScale = 0.86 * (1.0 + 0.018 * sin(t * 2.1) + 0.052 * speech);
        float2 glyphCoord = (p / max(glyphScale, 0.001)) + float2(0.036, -0.006);

        float3 shadowEval = agnesMarkSDF(glyphCoord - float2(-0.008, 0.011), t, speech, working);
        float shadowDist = min(shadowEval.x, shadowEval.y);
        float glyphShadow = 1.0 - smoothstep(-0.008, 0.036, shadowDist);
        interiorColor = mix(interiorColor, float3(0.11, 0.17, 0.48), 0.34 * glyphShadow);

        float3 markEval = agnesMarkSDF(glyphCoord, t, speech, working);
        float markDist = min(markEval.x, markEval.y);
        float glyphAA = max(2.1 / (minDim * glyphScale), 0.015);
        float glyphMask = 1.0 - smoothstep(-glyphAA * 0.5, glyphAA * 0.85, markDist);

        float dotBloom = exp(-max(0.0, markEval.y) * (11.5 - 2.5 * speech)) * (0.22 + 0.32 * speech + 0.20 * working);
        float crossbarBloom = exp(-markEval.z * 10.0) * (0.10 + 0.22 * working + 0.18 * speech);

        float2 flowAxis = float2(0.927, -0.375);
        float flowPhase = fract(dot(glyphCoord, flowAxis) * 0.55 - t * (0.28 + 0.36 * working));
        float flowGlint = exp(-pow((flowPhase - 0.5) * 5.2, 2.0));

        float3 glyphBase = mix(float3(0.93, 0.95, 1.00), float3(1.00, 1.00, 1.00), 0.65 + 0.35 * z);
        float3 glyphFlowTint = mix(float3(0.78, 0.85, 1.00), float3(1.00, 1.00, 1.00), flowGlint);
        float3 glyphColor = mix(glyphBase, glyphFlowTint, 0.45) + float3(0.10, 0.12, 0.18) * flowGlint;

        interiorColor += (agnesPeriwinkle * 0.50 + float3(0.38, 0.46, 0.95)) * (dotBloom + crossbarBloom) * (1.0 - glyphMask);
        interiorColor = mix(interiorColor, glyphColor, glyphMask * 0.985);

        float3 haloColor = mix(agnesPeriwinkle, agnesElectric, 0.5 + 0.5 * sin(theta * 3.0 - t));
        haloColor = mix(haloColor, agnesActiveIris, 0.35 * working);

        float alpha = clamp(bodyMask * (0.88 + 0.12 * fresnel) + haloMask * (1.0 - bodyMask), 0.0, 1.0);
        float3 finalRGB = interiorColor * bodyMask + haloColor * (haloMask * (1.0 - bodyMask));

        return float4(finalRGB * alpha, alpha);
    }
    """#

    public var speechLevel: Float = 0.0 {
        didSet {
            let clamped = speechLevel.isFinite ? min(1.0, max(0.0, speechLevel)) : 0.0
            if speechLevel != clamped {
                speechLevel = clamped
            }
        }
    }

    public var interactionStatus: InteractionStatus = .idle
    var isTaskPaused = false {
        didSet { if isTaskPaused != oldValue { syncDisplayLinkLifecycle() } }
    }

    /// Invoked on a stationary primary click (`<= 3.5pt` drag) so the orb can fold/unfold `LauncherPanel`
    /// between `.orb` mini mode and the composer while dragging moves the floating window smoothly.
    public var onOrbClicked: (@MainActor () -> Void)?

    public private(set) var isShaderCompiled: Bool = false

    public var isDisplayLinkPaused: Bool {
        guard let link = activeDisplayLink else {
            return true
        }
        return link.isPaused
    }

    private let metalLayer = CAMetalLayer()
    private let displayLinkProxy = OrbDisplayLinkProxy()
    private var activeDisplayLink: CAMetalDisplayLink?

    private var device: (any MTLDevice)?
    private var commandQueue: (any MTLCommandQueue)?
    private var pipelineState: (any MTLRenderPipelineState)?

    private var startTimestamp: CFTimeInterval?
    private var smoothedWorkingAmount: Float = 0.0
    private var lastStepTimestamp: CFTimeInterval?
    private var dragInitialMouseScreen: NSPoint?
    private var dragInitialWindowOrigin: NSPoint?
    private var didDragWindowDuringPress: Bool = false

    public override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        setAccessibilityElement(true)
        setAccessibilityRole(.button)
        self.displayLinkProxy.owner = self
        setupMetalBacking()
        updateDrawableSize()
        syncDisplayLinkLifecycle()
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    public override func makeBackingLayer() -> CALayer {
        metalLayer
    }

    public override var isOpaque: Bool {
        false
    }

    public override var mouseDownCanMoveWindow: Bool {
        false
    }

    public override func acceptsFirstMouse(for event: NSEvent?) -> Bool {
        true
    }

    public override func accessibilityPerformPress() -> Bool {
        onOrbClicked?()
        return true
    }

    public override func mouseDown(with event: NSEvent) {
        if event.modifierFlags.contains(.control), let contextMenu = self.menu {
            NSMenu.popUpContextMenu(contextMenu, with: event, for: self)
            return
        }
        dragInitialMouseScreen = NSEvent.mouseLocation
        dragInitialWindowOrigin = window?.frame.origin
        didDragWindowDuringPress = false
    }

    public override func mouseDragged(with event: NSEvent) {
        guard let startMouse = dragInitialMouseScreen,
              let startOrigin = dragInitialWindowOrigin,
              let window
        else {
            return
        }
        let currentMouse = NSEvent.mouseLocation
        let dx = currentMouse.x - startMouse.x
        let dy = currentMouse.y - startMouse.y
        if !didDragWindowDuringPress && hypot(dx, dy) <= 3.5 {
            return
        }
        didDragWindowDuringPress = true
        window.setFrameOrigin(NSPoint(x: round(startOrigin.x + dx), y: round(startOrigin.y + dy)))
    }

    public override func mouseUp(with event: NSEvent) {
        let wasDrag = didDragWindowDuringPress
        dragInitialMouseScreen = nil
        dragInitialWindowOrigin = nil
        didDragWindowDuringPress = false
        if !wasDrag, bounds.contains(convert(event.locationInWindow, from: nil)) {
            onOrbClicked?()
        }
    }

    public override func layout() {
        super.layout()
        updateDrawableSize()
    }

    public override func viewDidChangeBackingProperties() {
        super.viewDidChangeBackingProperties()
        updateDrawableSize()
    }

    public override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        updateDrawableSize()
        syncDisplayLinkLifecycle()
    }

    public override func viewDidHide() {
        super.viewDidHide()
        syncDisplayLinkLifecycle()
    }

    public override func viewDidUnhide() {
        super.viewDidUnhide()
        syncDisplayLinkLifecycle()
    }

    /// Loads `BlossomOrb.metal` from `bundle` when packaged inside `SkyPilot.app`, falling back
    /// seamlessly to `embeddedMetalSource` when invoked via `swift run` or `swift test`.
    public nonisolated static func compileShaderLibrary(
        device: any MTLDevice,
        bundle: Bundle = .main
    ) throws -> (library: any MTLLibrary, usedBundleResource: Bool) {
        if let metalURL = bundle.url(forResource: "BlossomOrb", withExtension: "metal"),
           let bundledSource = try? String(contentsOf: metalURL, encoding: .utf8),
           !bundledSource.isEmpty {
            let library = try device.makeLibrary(source: bundledSource, options: nil)
            return (library, true)
        }

        let fallbackLibrary = try device.makeLibrary(source: embeddedMetalSource, options: nil)
        return (fallbackLibrary, false)
    }

    /// Offscreen only. An attached CAMetalDisplayLink owns drawable acquisition for its layer.
    public func renderFrame(at timestamp: CFTimeInterval = CACurrentMediaTime()) {
        guard activeDisplayLink == nil, let drawable = metalLayer.nextDrawable() else { return }
        renderFrame(at: timestamp, into: drawable)
    }

    private func renderFrame(at timestamp: CFTimeInterval, into drawable: any CAMetalDrawable) {
        updateDrawableSize()
        guard let commandQueue,
              pipelineState != nil,
              metalLayer.drawableSize.width >= 1.0,
              metalLayer.drawableSize.height >= 1.0,
              let commandBuffer = commandQueue.makeCommandBuffer()
        else {
            return
        }

        let baseTime: CFTimeInterval
        if let existing = startTimestamp {
            baseTime = existing
        } else {
            startTimestamp = timestamp
            baseTime = timestamp
        }

        let dt: Float
        if let prev = lastStepTimestamp {
            dt = Float(min(0.1, max(0.0, timestamp - prev)))
        } else {
            dt = 1.0 / 60.0
        }
        lastStepTimestamp = timestamp

        let targetWorking: Float = (interactionStatus == .inProgress) ? 1.0 : 0.0
        let blend = min(1.0, dt * 6.0)
        smoothedWorkingAmount += (targetWorking - smoothedWorkingAmount) * blend

        encodeOrb(into: drawable.texture, commandBuffer: commandBuffer, time: timestamp - baseTime)
        commandBuffer.present(drawable)
        commandBuffer.commit()
    }

    func encodeFlightOrb(into image: any MTLTexture, viewport: MTLViewport, commandBuffer: any MTLCommandBuffer) {
        let now = CACurrentMediaTime()
        encodeOrb(into: image, commandBuffer: commandBuffer, time: now - (startTimestamp ?? now), viewport: viewport)
    }

    private func encodeOrb(
        into image: any MTLTexture, commandBuffer: any MTLCommandBuffer, time: TimeInterval,
        viewport: MTLViewport? = nil
    ) {
        guard let pipelineState else { return }
        var uniforms = BlossomOrbUniforms(
            time: Float(max(0.0, time)),
            speechLevel: speechLevel,
            workingAmount: smoothedWorkingAmount,
            resolution: SIMD2<Float>(
                Float(viewport?.width ?? Double(image.width)),
                Float(viewport?.height ?? Double(image.height))
            )
        )

        let passDescriptor = MTLRenderPassDescriptor()
        passDescriptor.colorAttachments[0].texture = image
        passDescriptor.colorAttachments[0].loadAction = viewport == nil ? .clear : .load
        passDescriptor.colorAttachments[0].storeAction = .store
        passDescriptor.colorAttachments[0].clearColor = MTLClearColor(red: 0, green: 0, blue: 0, alpha: 0)

        guard let encoder = commandBuffer.makeRenderCommandEncoder(descriptor: passDescriptor) else {
            return
        }
        if let viewport { encoder.setViewport(viewport) }
        encoder.setRenderPipelineState(pipelineState)
        encoder.setFragmentBytes(
            &uniforms,
            length: MemoryLayout<BlossomOrbUniforms>.stride,
            index: 0
        )
        encoder.drawPrimitives(type: .triangle, vertexStart: 0, vertexCount: 3)
        encoder.endEncoding()
    }

    // MARK: - Private Metal & DisplayLink Setup

    fileprivate func stepAnimation(_ update: CAMetalDisplayLink.Update) {
        guard let window, window.isVisible, !isHiddenOrHasHiddenAncestor else {
            if window == nil || isHiddenOrHasHiddenAncestor {
                syncDisplayLinkLifecycle()
            }
            return
        }
        renderFrame(at: update.targetTimestamp, into: update.drawable)
    }

    private func setupMetalBacking() {
        self.wantsLayer = true
        self.layer = metalLayer

        metalLayer.isOpaque = false
        metalLayer.backgroundColor = NSColor.clear.cgColor
        metalLayer.pixelFormat = .bgra8Unorm
        metalLayer.framebufferOnly = true

        guard let mtlDevice = MTLCreateSystemDefaultDevice(),
              let queue = mtlDevice.makeCommandQueue()
        else {
            return
        }

        self.device = mtlDevice
        self.commandQueue = queue
        metalLayer.device = mtlDevice

        do {
            let compiled = try Self.compileShaderLibrary(device: mtlDevice)
            guard let vertexFn = compiled.library.makeFunction(name: "blossomOrbVertex"),
                  let fragmentFn = compiled.library.makeFunction(name: "blossomOrbFragment")
            else {
                return
            }

            let pipelineDesc = MTLRenderPipelineDescriptor()
            pipelineDesc.label = "SkyPilot.BlossomOrbPipeline"
            pipelineDesc.vertexFunction = vertexFn
            pipelineDesc.fragmentFunction = fragmentFn

            if let colorAttachment = pipelineDesc.colorAttachments[0] {
                colorAttachment.pixelFormat = metalLayer.pixelFormat
                colorAttachment.isBlendingEnabled = true
                colorAttachment.rgbBlendOperation = .add
                colorAttachment.alphaBlendOperation = .add
                colorAttachment.sourceRGBBlendFactor = .one
                colorAttachment.destinationRGBBlendFactor = .oneMinusSourceAlpha
                colorAttachment.sourceAlphaBlendFactor = .one
                colorAttachment.destinationAlphaBlendFactor = .oneMinusSourceAlpha
            }

            self.pipelineState = try mtlDevice.makeRenderPipelineState(descriptor: pipelineDesc)
            self.isShaderCompiled = true
        } catch {
            self.isShaderCompiled = false
        }
    }

    private func updateDrawableSize() {
        guard bounds.width.isFinite, bounds.height.isFinite else {
            return
        }
        let scale = window?.backingScaleFactor ?? NSScreen.main?.backingScaleFactor ?? 2.0
        let safeScale = (scale.isFinite && scale > 0) ? scale : 2.0
        metalLayer.contentsScale = safeScale
        let widthPx = max(1.0, round(bounds.width * safeScale))
        let heightPx = max(1.0, round(bounds.height * safeScale))
        let targetSize = CGSize(width: widthPx, height: heightPx)
        if metalLayer.drawableSize != targetSize {
            metalLayer.drawableSize = targetSize
        }
    }

    private func syncDisplayLinkLifecycle() {
        guard window != nil else {
            activeDisplayLink?.invalidate()
            activeDisplayLink = nil
            lastStepTimestamp = nil
            return
        }

        if isHiddenOrHasHiddenAncestor || isTaskPaused {
            activeDisplayLink?.isPaused = true
            lastStepTimestamp = nil
            return
        }

        if let existing = activeDisplayLink {
            existing.isPaused = false
        } else {
            let link = CAMetalDisplayLink(metalLayer: metalLayer)
            link.delegate = displayLinkProxy
            link.isPaused = false
            link.add(to: .main, forMode: .common)
            activeDisplayLink = link
        }
    }
}
