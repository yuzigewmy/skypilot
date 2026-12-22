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

// Signed distance to a tapered capsule segment between `a` (radius `ra`) and `b` (radius `rb`).
static inline float agnesTaperedSegmentSDF(float2 p, float2 a, float2 b, float ra, float rb) {
    float2 v = b - a;
    float2 w = p - a;
    float h = clamp(dot(w, v) / max(dot(v, v), 1e-6), 0.0, 1.0);
    float r = mix(ra, rb, h);
    return length(w - v * h) - r;
}

// Piecewise-smooth variable-radius quadratic Bezier SDF.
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

// Evaluates the official Agnes calligraphic "A/i" mark in normalized orb space (`x` right, `y` up),
// returning `(bodySDF, satelliteDotSDF, crossbarCenterDist)` with live levitation & micro-orbit.
static inline float3 agnesMarkSDF(float2 q, float t, float speech, float working) {
    // Convert 64x64 top-left reference coordinates `(gx, gy)` -> centered `(qx, qy)` (`y` up).
    // qx = (gx - 31.8) / 58.0, qy = (30.8 - gy) / 58.0
    float2 sweepA0 = float2( 0.2707,  0.1517); // (47.5, 22.0) apex entry
    float2 sweepA1 = float2( 0.1103, -0.1069); // (38.2, 37.0) diagonal waist
    float2 sweepA2 = float2(-0.1690, -0.3345); // (22.0, 50.2) lower trough

    float2 sweepB1 = float2(-0.3552, -0.4000); // (11.2, 54.0) crescent belly
    float2 sweepB2 = float2(-0.4172, -0.1966); // ( 7.6, 42.2) tapered left tip

    float dSweep1 = agnesQuadraticStrokeSDF(q, sweepA0, sweepA1, sweepA2, 0.0397, 0.0621, 0.0862);
    float dSweep2 = agnesQuadraticStrokeSDF(q, sweepA2, sweepB1, sweepB2, 0.0862, 0.0707, 0.0065);
    float dSweep = agnesSmoothMin(dSweep1, dSweep2, 0.021);

    // Apex bridge & anchored right stem of "A".
    float dApex = agnesTaperedSegmentSDF(q, float2(0.2690, 0.1517), float2(0.3172, 0.1483), 0.0379, 0.0345);
    float dStem = agnesTaperedSegmentSDF(q, float2(0.3190, 0.1483), float2(0.2569, -0.3966), 0.0310, 0.0325);

    // Calligraphic 4-point astral crossbar flare across the right stem.
    float2 bar0 = float2(0.1460, -0.2103);
    float2 bar1 = float2(0.2707, -0.2362);
    float2 bar2 = float2(0.4190, -0.1793);
    float flareBoost = 1.0 + 0.12 * speech + 0.08 * working * (0.5 + 0.5 * sin(t * 5.2));
    float dBar = agnesQuadraticStrokeSDF(q, bar0, bar1, bar2, 0.0075, 0.0410 * flareBoost, 0.0075);

    float dBody = min(min(dSweep, dApex), agnesSmoothMin(dStem, dBar, 0.038));

    // Levitating "i" intelligence beacon dot above the apex: subtle float + orbital pulse while working.
    float2 dotBase = float2(0.2940, 0.3560); // (48.85, 10.15)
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

    // Preserve living harmonic glass contour: breathing + counter-rotating multi-petal modulation.
    float spinRate = mix(0.65, 1.90, working);
    float breath = 0.026 * sin(t * 2.1) + 0.082 * speech;
    float petalPrimary = cos(6.0 * theta - t * spinRate * 1.35);
    float petalSecondary = sin(4.0 * theta + t * spinRate * 0.95 + 1.1);
    float petalEnvelope = (0.038 + 0.108 * speech + 0.034 * working) * petalPrimary
                        + (0.020 + 0.052 * speech) * petalSecondary;

    float orbRadius = clamp(0.69 + breath + petalEnvelope, 0.36, 0.94);

    // Soft anti-aliased glass shell boundary and volumetric outer aura.
    float edgeSoftness = max(2.2 / minDim, 0.020);
    float bodyMask = 1.0 - smoothstep(orbRadius - edgeSoftness, orbRadius + edgeSoftness, r);
    float haloMask = exp(-max(0.0, r - orbRadius * 0.72) * (4.3 - 1.3 * speech))
                   * (0.28 + 0.44 * speech + 0.12 * working);

    // Normalized interior spherical coordinate for 3D glass Fresnel + plasma caustics.
    float normR = clamp(r / max(orbRadius, 0.001), 0.0, 1.0);
    float z = sqrt(max(0.0, 1.0 - normR * normR));
    float fresnel = pow(1.0 - z, 2.35);

    // Internal Agnes indigo-ultramarine aurora caustics (damped smoothly at r=0 to avoid polar pinch).
    float swirlAngle = theta + (1.0 - normR) * (1.35 + 1.25 * working) - t * spinRate;
    float radialCausticFade = smoothstep(0.10, 0.48, normR);
    float plasmaWave = 0.5 + 0.5 * radialCausticFade * sin(5.0 * swirlAngle + normR * 4.8 - t * 2.2);
    float corePulse = exp(-normR * normR * (3.1 - 0.95 * speech));

    // Official Agnes brand color ramp (#101438 -> #3248AF -> #5E57FE -> #6983FC -> active violet-iris).
    float3 agnesAbyss      = float3(0.055, 0.070, 0.210);
    float3 agnesRoyal      = float3(0.185, 0.270, 0.680); // --agnes-color-brand-blue-600 (#3248AF)
    float3 agnesElectric   = float3(0.369, 0.341, 0.996); // DEFAULT_BRANDING.accent (#5E57FE)
    float3 agnesPeriwinkle = float3(0.412, 0.514, 0.988); // --agnes-color-brand-blue-400 (#6983FC)
    float3 agnesActiveIris = float3(0.640, 0.420, 1.000);

    float3 basePalette = mix(agnesAbyss, agnesRoyal, 0.32 + 0.68 * plasmaWave);
    basePalette = mix(basePalette, agnesElectric, 0.50 * (0.5 + 0.5 * radialCausticFade * petalPrimary));
    basePalette = mix(basePalette, agnesPeriwinkle, 0.38 * fresnel + 0.18 * speech * plasmaWave);
    basePalette = mix(basePalette, agnesActiveIris, clamp(0.32 * working + 0.34 * speech * plasmaWave, 0.0, 0.78));

    // Orbiting rim energy arc during active tool/task execution (`workingAmount`).
    float orbitArc = pow(0.5 + 0.5 * cos(theta - t * 3.2), 5.0) * smoothstep(0.52, 0.98, normR) * working;

    // Specular top-left glass highlight + crisp Fresnel rim.
    float2 lightDir = normalize(float2(-0.48, 0.62));
    float specDot = max(0.0, dot(p / max(orbRadius, 0.001), lightDir) * 0.65 + z * 0.55);
    float specular = pow(specDot, 12.0) * 0.40;

    float3 interiorColor = basePalette * (0.74 + 0.44 * corePulse)
                         + float3(0.68, 0.80, 1.00) * (fresnel * (0.72 + 0.38 * speech) + specular + 0.52 * orbitArc)
                         + float3(0.44, 0.62, 1.00) * (corePulse * (0.42 + 0.22 * speech));

    // Evaluate procedural Agnes "A/i" emblem optically centered inside the 3D refractive orb.
    float glyphScale = 0.86 * (1.0 + 0.018 * sin(t * 2.1) + 0.052 * speech);
    float2 glyphCoord = (p / max(glyphScale, 0.001)) + float2(0.036, -0.006);

    // Tight indigo contrast rim behind both the "A" stroke and levitating "i" dot even at peak speech.
    float3 shadowEval = agnesMarkSDF(glyphCoord - float2(-0.008, 0.011), t, speech, working);
    float shadowDist = min(shadowEval.x, shadowEval.y);
    float glyphShadow = 1.0 - smoothstep(-0.008, 0.036, shadowDist);
    interiorColor = mix(interiorColor, float3(0.11, 0.17, 0.48), 0.34 * glyphShadow);

    float3 markEval = agnesMarkSDF(glyphCoord, t, speech, working);
    float markDist = min(markEval.x, markEval.y);
    float glyphAA = max(2.1 / (minDim * glyphScale), 0.015);
    float glyphMask = 1.0 - smoothstep(-glyphAA * 0.5, glyphAA * 0.85, markDist);

    // Volumetric starlight bloom around the levitating "i" beacon dot & crossbar flare.
    float dotBloom = exp(-max(0.0, markEval.y) * (11.5 - 2.5 * speech)) * (0.22 + 0.32 * speech + 0.20 * working);
    float crossbarBloom = exp(-markEval.z * 10.0) * (0.10 + 0.22 * working + 0.18 * speech);

    // Agnes 112-degree `brand-flow` iridescent light sweep across the pearl-white emblem.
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

    // Output premultiplied alpha for clean transparent CAMetalLayer compositing.
    return float4(finalRGB * alpha, alpha);
}
