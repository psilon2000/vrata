"""Pattern-cut shirts, a woven scarf and an open cardigan for the last four presets."""

from math import cos, pi, sin

from clothing import body, front_depth, weave
from geometry import interpolate, mix, smoothstep, tint
from portrait_series import pigments
from wardrobe import chest_weights


POPLIN = pigments("A7463D", "E8856E")
TWILL = pigments("30354A", "58617F")
CARDIGAN = pigments("541D32", "964252")
LINEN = pigments("293F33", "698574")

PULSE_SHIRT = [
    (.864, .006, .004, .004), (.899, .106, .068, .055), (.966, .185, .123, .085),
    (1.063, .196, .139, .097), (1.178, .227, .151, .109), (1.245, .240, .128, .108),
    (1.292, .198, .093, .087), (1.345, .078, .065, .069),
]
STUDIO_COAT = [
    (.864, .007, .005, .004), (.912, .145, .081, .074), (.975, .216, .127, .098),
    (1.120, .230, .136, .117), (1.213, .253, .142, .126), (1.261, .253, .127, .122),
    (1.305, .180, .092, .093), (1.345, .080, .068, .070),
]
SUMMIT_KNIT = [
    (.864, .006, .004, .004), (.895, .122, .079, .060), (.954, .200, .128, .094),
    (1.040, .209, .141, .098), (1.166, .218, .148, .112), (1.236, .237, .125, .104),
    (1.288, .194, .087, .083), (1.345, .075, .064, .062),
]
CURRENT_OVERSHIRT = [
    (.864, .006, .004, .004), (.902, .129, .078, .068), (.964, .213, .122, .093),
    (1.079, .221, .130, .113), (1.195, .262, .149, .132), (1.251, .256, .131, .123),
    (1.300, .202, .098, .106), (1.345, .086, .073, .079),
]


def poplin_folds(x, z):
    return .0028*cos(58*x+32*z)*sin(8*z)**2


def pulse_shirt(palette):
    surface = body(PULSE_SHIRT, POPLIN, palette, poplin_folds)
    seam, cloth = POPLIN
    pearl = pigments("F1B587")[0]

    def open_neck(t, u):
        side = 2*u-1
        x = side*mix(.006, .053, t)
        z = mix(1.203, 1.349, t)
        y = front_depth(PULSE_SHIRT, x, z)-.0045-.003*sin(pi*u)
        y = mix(y, -.049+.024*side**2, smoothstep(1.333, 1.349, z))
        return (x, y, z), tint(palette.skin, palette.shadow, .22*side**2), chest_weights(z)

    def collar(t, u, side):
        x = side*mix(mix(.045, .079, u), mix(.059, .136, u), t)
        z = mix(1.344-.020*u, 1.203+.070*u, t)
        y = front_depth(PULSE_SHIRT, x, z)-.006-.019*sin(pi*t)*sin(pi*u*.9)
        tone = .42+.43*sin(pi*u*.84)-.19*smoothstep(.88, 1, u)
        return (x, y, z), weave(seam, cloth, x, z, tone), chest_weights(z)

    def placket(t, u):
        z = mix(.905, 1.221, t)
        x = .025*(1-t)**2 + .026*(u-.5)
        y = front_depth(PULSE_SHIRT, x, z)-poplin_folds(x, z)-.005-.004*sin(pi*u)
        return (x, y, z), tint(seam, cloth, .84-.39*smoothstep(.77, 1, u)), chest_weights(z)

    surface.grid(10, 8, open_neck)
    for side in (-1, 1):
        surface.grid(9, 5, lambda t, u: collar(t, u, side), flip=side > 0)
    surface.grid(12, 4, placket)
    add_buttons(surface, PULSE_SHIRT, ((.021, .943), (.010, 1.031), (.004, 1.119), (0, 1.200)),
                .0058, seam, pearl, .014)
    return surface


def scarf_dye(stripe, relief):
    blue, ochre, cream, copper = pigments("225262", "BE915F", "E5C7A6", "AD563F")
    dye = interpolate([(0, *blue), (.32, *blue), (.40, *ochre), (.49, *copper),
                       (.58, *copper), (.67, *cream), (.83, *cream), (.92, *ochre), (1, *blue)], stripe % 1)
    return tint(dye, blue, relief)


def studio_coat(palette):
    surface = body(STUDIO_COAT, TWILL, palette, lambda x, z: .003*cos(48*x+24*z)*sin(8*z)**2)
    wool, shadow = pigments("CEBB9C", "897467")

    def underlayer(t, u):
        z = mix(.901, 1.228, t)
        x = (2*u-1)*(.060+.041*t)
        y = front_depth(STUDIO_COAT, x, z)-.007
        return (x, y, z), weave(shadow, wool, x, z, .69+.14*cos(2*pi*u)), chest_weights(z)

    def roll(t, u):
        a = -2*pi*t
        cross = 2*pi*u
        front = max(0, cos(a))
        ridge = .003*cos(3*cross+2*a)
        x = (.090+(.026+ridge)*cos(cross))*sin(a)
        y = .007-(.089+(.031+ridge)*cos(cross))*cos(a)-.044*front**2
        z = 1.361-.103*front**1.6+.024*sin(a)+(.032+ridge)*sin(cross)
        dye = scarf_dye(2.0*t+.20*sin(cross)+.13*cos(a), .09+.10*cos(3*cross+a))
        return (x, y, z), dye, chest_weights(z)

    def tail(t, u, side):
        z = mix(1.315, .917 if side < 0 else 1.058, t) + .020*sin(pi*u)*t**8
        x = side*mix(.062, .107 if side < 0 else .098, t)+(u-.5)*(.079+.017*t)
        y = front_depth(STUDIO_COAT, x, z)-.014-.018*sin(pi*u)-.013*cos(pi*t/2)
        dye = scarf_dye(2.8*t+.22*u+.14*side, .12+.13*cos(4*pi*u+t))
        return (x, y, z), dye, chest_weights(z)

    surface.grid(11, 8, underlayer)
    surface.torus(30, 10, roll)
    for side in (-1, 1):
        surface.grid(23, 7, lambda t, u: tail(t, u, side), flip=True)
    return surface


def open_layers(surface, profile, palette, fabric, width_curve, neckline, ribbed):
    seam, cloth = fabric
    cream, binding = pigments("EFE1CE", "B5A493")

    def front(t, u, skin):
        side = 2*u-1
        edge = neckline+.025*side*side
        z = mix(edge, 1.350, t) if skin else mix(.893, edge, t)
        x = side*interpolate(width_curve, z)[0]
        y = front_depth(profile, x, z)-.008
        if skin:
            y = mix(y, -.048+.025*side*side, smoothstep(1.331, 1.350, z))
        shade = tint(palette.skin, palette.shadow, .19*side*side) if skin else weave(
            binding, cream, x, z, .88-.31*smoothstep(.89, 1, t))
        return (x, y, z), shade, chest_weights(z)

    def edge(t, u, side):
        z = mix(.897, 1.342, t)
        width = interpolate(width_curve, z)[0]
        binding_width = .036 if ribbed else mix(.018, .058, smoothstep(1.23, 1.30, z))
        if not ribbed:
            binding_width *= 1-.65*smoothstep(1.30, 1.342, z)
        x = side*(width-.006+binding_width*u)
        y = front_depth(profile, x, z)-.005-.007*sin(pi*u)
        if not ribbed:
            collar_fold = smoothstep(1.15, 1.24, z)*(1-smoothstep(1.27, 1.345, z))
            y -= .023*sin(pi*u)*collar_fold
        ribs = cos(5*pi*u) if ribbed else sin(pi*u)
        tone = .75+.19*ribs-.22*smoothstep(.80, 1, u)
        return (x, y, z), weave(seam, cloth, x, z, tone), chest_weights(z)

    surface.grid(15, 10, lambda t, u: front(t, u, False))
    surface.grid(6, 10, lambda t, u: front(t, u, True))
    for side in (-1, 1):
        surface.grid(16, 10 if ribbed else 6, lambda t, u: edge(t, u, side), flip=side < 0)


def add_buttons(surface, profile, centers, radius, rim, face, relief):
    for center_x, center_z in centers:
        def button(r, u):
            angle = -2*pi*u
            x = center_x+radius*r*cos(angle)
            z = center_z+radius*r*sin(angle)
            y = front_depth(profile, x, z)-relief-.003*(1-r*r)
            return (x, y, z), tint(face, rim, .71*smoothstep(.65, 1, r)), chest_weights(z)

        surface.disk(2, 9, button)


def summit_cardigan(palette):
    surface = body(SUMMIT_KNIT, CARDIGAN, palette, lambda x, z: .0023*cos(145*x+3*z))
    width = [(.89, .020), (1.03, .032), (1.16, .055), (1.26, .072), (1.345, .052)]
    open_layers(surface, SUMMIT_KNIT, palette, CARDIGAN, width, 1.261, ribbed=True)
    add_buttons(surface, SUMMIT_KNIT, ((.058, .962), (.067, 1.052), (.082, 1.142)),
                .007, *pigments("621C30", "875463"), .016)
    return surface


def current_overshirt(palette):
    surface = body(CURRENT_OVERSHIRT, LINEN, palette, lambda x, z: .0026*cos(81*x+44*z)*sin(8*z)**2)
    width = [(.89, .024), (1.06, .038), (1.19, .053), (1.29, .068), (1.345, .055)]
    open_layers(surface, CURRENT_OVERSHIRT, palette, LINEN, width, 1.251, ribbed=False)
    seam, cloth = LINEN

    def patch(t, u):
        x = mix(.094, .185, u)
        z = mix(1.093+.012*(2*u-1)**4, 1.177+.052*(x-.1), t)
        y = front_depth(CURRENT_OVERSHIRT, x, z)-.006-.004*sin(pi*u)
        shade = .52+.20*smoothstep(.88, .94, t)-.29*smoothstep(.95, 1, t)
        return (x, y, z), weave(seam, cloth, x, z, shade), chest_weights(z)

    surface.grid(8, 8, patch)
    add_buttons(surface, CURRENT_OVERSHIRT, ((-.068, 1.082), (-.058, .990), (-.054, .926)),
                .006, *pigments("543931", "A86F4F"), .016)
    return surface
