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
private final class OrbDisplayLinkProxy: NSObject {
    weak var owner: BlossomOrbView?

    @objc func handleDisplayLink(_ link: CADisplayLink) {
        guard let owner else {
            link.invalidate()
            return
        }
        owner.stepAnimation(at: link.timestamp)
    }
}

/// 6-petal luminous Metal plasma/glass orb driven by real-time `SpeechEnvelopeFFT` energy and
/// `InteractionStatus`. Loads `BlossomOrb.metal` from `Bundle.main` inside `SkyPilot.app` and
/// seamlessly falls back to `embeddedMetalSource` under `swift run` / `swift test`.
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

        // Breathing base radius + 6-petal counter-rotating harmonic blossom modulation.
        float spinRate = mix(0.65, 1.85, working);
        float breath = 0.028 * sin(t * 2.1) + 0.085 * speech;
        float petalPrimary = cos(6.0 * theta - t * spinRate * 1.4);
        float petalSecondary = sin(6.0 * theta + t * spinRate * 0.9 + 1.1);
        float petalEnvelope = (0.045 + 0.115 * speech + 0.035 * working) * petalPrimary
                            + (0.022 + 0.055 * speech) * petalSecondary;

        float orbRadius = clamp(0.68 + breath + petalEnvelope, 0.35, 0.94);

        // Soft anti-aliased glass shell boundary and volumetric outer aura.
        float edgeSoftness = max(2.2 / minDim, 0.022);
        float bodyMask = 1.0 - smoothstep(orbRadius - edgeSoftness, orbRadius + edgeSoftness, r);
        float haloMask = exp(-max(0.0, r - orbRadius * 0.72) * (4.4 - 1.3 * speech)) * (0.28 + 0.42 * speech);

        // Normalized interior spherical coordinate for glass Fresnel + plasma swirl.
        float normR = clamp(r / max(orbRadius, 0.001), 0.0, 1.0);
        float z = sqrt(max(0.0, 1.0 - normR * normR));
        float fresnel = pow(1.0 - z, 2.4);

        // Internal plasma caustics driven by 6-fold angular interference.
        float swirlAngle = theta + (1.0 - normR) * (1.4 + 1.2 * working) - t * spinRate;
        float plasmaWave = 0.5 + 0.5 * sin(6.0 * swirlAngle + normR * 5.2 - t * 2.4);
        float corePulse = exp(-normR * normR * (3.2 - 1.2 * speech));

        float3 deepSapphire = float3(0.05, 0.22, 0.62);
        float3 electricCyan = float3(0.16, 0.78, 1.00);
        float3 blossomViolet = float3(0.58, 0.32, 0.98);
        float3 activeCoral = float3(0.98, 0.46, 0.82);

        float3 basePalette = mix(deepSapphire, electricCyan, plasmaWave);
        basePalette = mix(basePalette, blossomViolet, 0.42 * (0.5 + 0.5 * petalPrimary));
        basePalette = mix(basePalette, activeCoral, clamp(0.28 * working + 0.45 * speech * plasmaWave, 0.0, 0.85));

        // Specular top-left glass highlight + crisp Fresnel rim.
        float2 lightDir = normalize(float2(-0.48, 0.62));
        float specDot = max(0.0, dot(p / max(orbRadius, 0.001), lightDir) * 0.65 + z * 0.55);
        float specular = pow(specDot, 10.0) * 0.55;

        float3 interiorColor = basePalette * (0.62 + 0.55 * corePulse)
                             + float3(0.75, 0.92, 1.0) * (fresnel * (0.65 + 0.35 * speech) + specular)
                             + float3(0.95, 0.98, 1.0) * (corePulse * (0.20 + 0.45 * speech));

        float3 haloColor = mix(electricCyan, blossomViolet, 0.5 + 0.5 * sin(theta * 3.0 - t));

        float alpha = clamp(bodyMask * (0.86 + 0.14 * fresnel) + haloMask * (1.0 - bodyMask), 0.0, 1.0);
        float3 finalRGB = interiorColor * bodyMask + haloColor * (haloMask * (1.0 - bodyMask));

        // Output premultiplied alpha for clean transparent CAMetalLayer compositing.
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

    public private(set) var isShaderCompiled: Bool = false

    public var isDisplayLinkPaused: Bool {
        guard let link = activeDisplayLink else {
            return true
        }
        return link.isPaused
    }

    private let metalLayer = CAMetalLayer()
    private let displayLinkProxy = OrbDisplayLinkProxy()
    private var activeDisplayLink: CADisplayLink?

    private var device: (any MTLDevice)?
    private var commandQueue: (any MTLCommandQueue)?
    private var pipelineState: (any MTLRenderPipelineState)?

    private var startTimestamp: CFTimeInterval?
    private var smoothedWorkingAmount: Float = 0.0
    private var lastStepTimestamp: CFTimeInterval?

    public override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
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

    /// Renders a single Metal frame into `CAMetalLayer` (safe to invoke directly in smoke tests).
    public func renderFrame(at timestamp: CFTimeInterval = CACurrentMediaTime()) {
        updateDrawableSize()
        guard let commandQueue,
              pipelineState != nil,
              metalLayer.drawableSize.width >= 1.0,
              metalLayer.drawableSize.height >= 1.0,
              let drawable = metalLayer.nextDrawable(),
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

    fileprivate func stepAnimation(at timestamp: CFTimeInterval) {
        guard let window, window.isVisible, !isHiddenOrHasHiddenAncestor else {
            if window == nil || isHiddenOrHasHiddenAncestor {
                syncDisplayLinkLifecycle()
            }
            return
        }
        renderFrame(at: timestamp)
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

        if isHiddenOrHasHiddenAncestor {
            activeDisplayLink?.isPaused = true
            lastStepTimestamp = nil
            return
        }

        if let existing = activeDisplayLink {
            existing.isPaused = false
        } else {
            let link = self.displayLink(
                target: displayLinkProxy,
                selector: #selector(OrbDisplayLinkProxy.handleDisplayLink(_:))
            )
            link.isPaused = false
            link.add(to: .main, forMode: .common)
            activeDisplayLink = link
        }
    }
}
