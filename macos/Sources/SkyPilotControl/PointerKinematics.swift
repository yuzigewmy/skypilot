import CoreGraphics
import Foundation
import SkyPilotProtocol

public typealias CursorSpeedPreset = MovementPreset

public enum PointerKinematics {
    private static let calibrationDistancePoints = 600.0
    private static let logScalePoints = 60.0
    private static let minimumAnimatedDistancePoints = 2.0
    private static let maxTiltAngleDegrees = 35.0
    private static let maxSamplingFPS = 2_400.0
    private static let maxTrajectorySteps = 10_000

    /// Computes 600pt-calibrated logarithmic movement duration in seconds.
    /// Returns `0.0` when `preset == .fast`, `!distancePoints.isFinite`, or `distancePoints < 2.0`.
    public static func durationSeconds(distancePoints: Double, preset: MovementPreset) -> Double {
        guard distancePoints.isFinite, distancePoints >= minimumAnimatedDistancePoints else {
            return 0.0
        }

        let ratePointsPerSecond: Double
        switch preset {
        case .fast:
            return 0.0
        case .deliberate:
            ratePointsPerSecond = 450.0
        case .balanced:
            ratePointsPerSecond = 900.0
        }

        let numerator = log(1.0 + distancePoints / logScalePoints)
        let denominator = log(1.0 + calibrationDistancePoints / logScalePoints)
        guard denominator > 0.0 else {
            return 0.0
        }

        let duration = (calibrationDistancePoints / ratePointsPerSecond) * (numerator / denominator)
        return duration.isFinite && duration > 0.0 ? duration : 0.0
    }

    /// Samples a 120Hz (default) trajectory along `from -> waypoints -> to` using smoothstep
    /// `s(u) = 3*u^2 - 2*u^3`. Starts at `from` whenever `duration > 0` and always ends at `to`.
    public static func interpolateTrajectory(
        from: CGPoint,
        to: CGPoint,
        waypoints: [CGPoint] = [],
        preset: MovementPreset,
        fps: Double = 120.0
    ) -> [CGPoint] {
        let toIsFinite = to.x.isFinite && to.y.isFinite
        let fromIsFinite = from.x.isFinite && from.y.isFinite

        guard toIsFinite else {
            return fromIsFinite ? [from] : [.zero]
        }
        guard fromIsFinite else {
            return [to]
        }

        let finiteWaypoints = waypoints.filter { $0.x.isFinite && $0.y.isFinite }
        var vertices: [CGPoint] = []
        vertices.reserveCapacity(finiteWaypoints.count + 2)
        vertices.append(from)
        vertices.append(contentsOf: finiteWaypoints)
        vertices.append(to)

        var cumulativeDistances: [Double] = [0.0]
        cumulativeDistances.reserveCapacity(vertices.count)

        var runningDistance = 0.0
        for index in 0..<(vertices.count - 1) {
            let current = vertices[index]
            let next = vertices[index + 1]
            let dx = Double(next.x - current.x)
            let dy = Double(next.y - current.y)
            let segmentLength = hypot(dx, dy)
            guard segmentLength.isFinite else {
                return [to]
            }
            runningDistance += segmentLength
            guard runningDistance.isFinite else {
                return [to]
            }
            cumulativeDistances.append(runningDistance)
        }

        let totalDistance = runningDistance
        let duration = durationSeconds(distancePoints: totalDistance, preset: preset)
        guard duration > 0.0, totalDistance > 0.0 else {
            return [to]
        }

        let safeFPS = (fps.isFinite && fps > 0.0) ? min(fps, maxSamplingFPS) : 120.0
        let rawStepCount = ceil(duration * safeFPS)
        let stepCount = rawStepCount.isFinite
            ? max(1, min(maxTrajectorySteps, Int(rawStepCount)))
            : 1

        var sampledPoints: [CGPoint] = []
        sampledPoints.reserveCapacity(stepCount + 1)
        sampledPoints.append(from)

        if stepCount > 1 {
            let segmentCount = vertices.count - 1
            var segmentIndex = 0

            for step in 1..<stepCount {
                let u = Double(step) / Double(stepCount)
                // Smoothstep s(u) = 3u^2 - 2u^3 evaluated in Horner form u^2 * (3 - 2u)
                let s = u * u * (3.0 - 2.0 * u)
                let targetArcLength = s * totalDistance

                while segmentIndex + 1 < segmentCount
                    && cumulativeDistances[segmentIndex + 1] < targetArcLength
                {
                    segmentIndex += 1
                }

                let segStartDist = cumulativeDistances[segmentIndex]
                let segEndDist = cumulativeDistances[segmentIndex + 1]
                let segSpan = segEndDist - segStartDist
                let localT: Double
                if segSpan > 0.0 {
                    localT = min(1.0, max(0.0, (targetArcLength - segStartDist) / segSpan))
                } else {
                    localT = 0.0
                }

                let p0 = vertices[segmentIndex]
                let p1 = vertices[segmentIndex + 1]
                let x = Double(p0.x) + (Double(p1.x) - Double(p0.x)) * localT
                let y = Double(p0.y) + (Double(p1.y) - Double(p0.y)) * localT
                if x.isFinite && y.isFinite {
                    sampledPoints.append(CGPoint(x: x, y: y))
                }
            }
        }

        sampledPoints.append(to)
        return sampledPoints
    }

    /// Computes a natural lateral banking/tilt angle for the AI cursor clamped to `-35.0...35.0`
    /// degrees (`0.0` when distance `< 2.0` or coordinates are non-finite).
    public static func cursorAngleDegrees(from: CGPoint, to: CGPoint) -> Double {
        guard from.x.isFinite, from.y.isFinite, to.x.isFinite, to.y.isFinite else {
            return 0.0
        }

        let dx = Double(to.x - from.x)
        let dy = Double(to.y - from.y)
        let distance = hypot(dx, dy)
        guard distance.isFinite, distance >= minimumAnimatedDistancePoints else {
            return 0.0
        }

        let ramp = min(1.0, distance / logScalePoints)
        let rawAngle = (dx / distance) * 45.0 * ramp
        guard rawAngle.isFinite else {
            return 0.0
        }

        return min(maxTiltAngleDegrees, max(-maxTiltAngleDegrees, rawAngle))
    }
}
