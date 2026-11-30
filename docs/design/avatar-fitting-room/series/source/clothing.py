"""Orbit's button-front overshirt and Beacon's gathered crossover top."""

from math import cos, pi, sin, sqrt

from geometry import Surface, colour, interpolate, mix, smoothstep, tint
from wardrobe import NECK, chest_weights, neck_weights


ORBIT_CLOTH = tuple(map(colour, ("7C421B", "CF903E")))
BEACON_CLOTH = tuple(map(colour, ("451531", "883452")))

# Width, front depth and back depth in metres. Distinct weights in the square
# overshirt and the fitted, diagonal drape; the shoulder joints stay shared.
OVERSHIRT = [
    (.864, .006, .004, .004), (.888, .112, .075, .061), (.932, .206, .129, .095),
    (1.05, .232, .140, .112), (1.16, .246, .141, .118), (1.233, .256, .132, .118),
    (1.285, .240, .103, .112), (1.319, .170, .079, .095), (1.345, .075, .065, .068),
]
WRAP = [
    (.864, .006, .004, .004), (.891, .097, .067, .052), (.943, .185, .124, .081),
    (1.04, .190, .138, .099), (1.15, .228, .166, .107), (1.23, .242, .142, .109),
    (1.281, .222, .107, .094), (1.316, .151, .075, .087), (1.345, .074, .064, .064),
]


def weave(seam, cloth, x, z, tone):
    fibres = .035*cos(250*x+174*z)*cos(151*z-66*x)
    return tint(seam, cloth, min(1, max(0, tone+fibres)))


def front_depth(profile, x, z):
    width, depth, _ = interpolate(profile, z)
    return -depth*max(.012, 1-(x/width)**2)**.48


def body(profile, colours, palette, folds):
    surface = Surface()
    seam, cloth = colours

    def torso(t, u):
        z = mix(profile[0][0], profile[-1][0], t)
        theta = 2*pi*u
        width, _, back = interpolate(profile, z)
        x = width*sin(theta)
        front = max(0, cos(theta))
        y = front_depth(profile, x, z) - folds(x, z)*front if front else -back*cos(theta)
        tone = .52 + .18*front + 25*folds(x, z) + .04*cos(23*theta+7*t)
        tone *= .74+.26*smoothstep(.878, .941, z)
        return (x, y, z), weave(seam, cloth, x, z, tone), chest_weights(z)

    def neck(t, u):
        z = mix(NECK[0][0], NECK[-1][0], t)
        width, depth, center = interpolate(NECK, z)
        theta = 2*pi*u
        point = width*sin(theta), center - depth*cos(theta), z
        skin = tint(palette.shadow, palette.skin, .65+.27*cos(theta)+.05*sin(2*theta))
        return point, skin, neck_weights(z)

    surface.loft(20, 32, torso)
    surface.loft(7, 16, neck)
    return surface


def orbit_folds(x, z):
    return .0028*cos(44*x+17*z)*sin(7*z)**2


def orbit_shirt(palette):
    surface = body(OVERSHIRT, ORBIT_CLOTH, palette, orbit_folds)
    seam, cloth = ORBIT_CLOTH
    linen, ribbing = colour("F1DFBE"), colour("A58A72")

    def panel(v, u, skin):
        x = mix(-1, 1, u)
        edge = 1.276+.026*x*x
        z = mix(edge, 1.345, v) if skin else mix(.998, edge, v)
        x *= interpolate([(.998, .010), (1.16, .029), (1.28, .066), (1.345, .070)], z)[0]
        y = front_depth(OVERSHIRT, x, z)-.006
        pigments = tint(palette.skin, palette.light, .10) if skin else tint(
            linen, ribbing, .13 + .30*smoothstep(.90, 1, v) + .06*cos(170*x))
        return (x, y, z), pigments, chest_weights(z)

    surface.grid(7, 12, lambda v, u: panel(v, u, False))
    surface.grid(4, 12, lambda v, u: panel(v, u, True))

    def collar(v, u, side):
        start_x = mix(.047, .086, u)
        point_x = mix(.067, .139, u)
        x = side*mix(start_x, point_x, v)
        z = mix(1.342-.017*u, 1.204+.086*u, v)
        y = front_depth(OVERSHIRT, x, z) - .010 - .017*sin(pi*v)*sin(pi*u*.94)
        dye = weave(seam, cloth, x, z, .79-.34*smoothstep(.91, 1, u))
        return (x, y, z), dye, chest_weights(z)

    for side in (-1, 1):
        surface.grid(9, 5, lambda v, u: collar(v, u, side), flip=side < 0)

    def placket(v, u):
        z = mix(.905, 1.218, v)
        x = .013 + .014*(2*u-1)
        y = front_depth(OVERSHIRT, x, z)-.010-.003*sin(pi*u)
        tone = .78-.38*smoothstep(.67, 1, u)
        return (x, y, z), weave(seam, cloth, x, z, tone), chest_weights(z)

    surface.grid(10, 4, placket)
    for height in (.970, 1.062, 1.158):
        def button(r, u):
            theta = -2*pi*u
            x, z = .013 + .008*r*cos(theta), height + .008*r*sin(theta)
            y = front_depth(OVERSHIRT, x, z) - .018 - .004*(1-r*r)
            dye = tint(colour("F2D198"), seam, .65*smoothstep(.76, 1, r))
            return (x, y, z), dye, chest_weights(z)
        surface.disk(2, 10, button)
    return surface


def beacon_folds(x, z):
    return .0055*cos(106*(z-.57*x+.54*x*x))*smoothstep(1.18, .90, z)


def beacon_top(palette):
    surface = body(WRAP, BEACON_CLOTH, palette, beacon_folds)
    seam, cloth = BEACON_CLOTH

    def neckline(v, u):
        x = mix(-1, 1, u)
        low = 1.126 + (.188 if x < 0 else .216)*abs(x)
        z = mix(low, 1.345, v)
        x *= (.060+.018*v) * mix(.15, 1, sqrt(max(0, (z-1.126)/.219)))
        point = x, front_depth(WRAP, x, z) - .007, z
        return point, tint(palette.skin, palette.light, .13*sin(pi*u)*sin(pi*v)), chest_weights(z)

    surface.grid(10, 14, neckline)

    # The right edge crosses the waist, while the underlap dies into that
    # raised edge. Both strips conform to the underlying cloth.
    for sign, bottom in [(-1, .913), (1, 1.117)]:
        def binding(v, u):
            z = mix(bottom, 1.341, v)
            x = sign*mix(-.124 if sign < 0 else 0, .080, v**.87)
            x += sign*u*(.014+.024*sin(pi*v))
            y = front_depth(WRAP, x, z) - .011 - .006*sin(pi*u) - beacon_folds(x, z)
            tone = .70 + .21*sin(pi*u) - .39*smoothstep(.77, 1, u)
            return (x, y, z), weave(seam, cloth, x, z, tone), chest_weights(z)
        surface.grid(15, 5, binding, flip=sign < 0)
    return surface
