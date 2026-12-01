"""Tailored jacket, scoop of the neckline and articulated upper-body fit."""

from math import cos, pi, sin

from geometry import Surface, colour, interpolate, mix, smoothstep, tint, tube
from portrait import GOLD, LIGHT, SHADOW, SKIN


TEAL = colour("125564")
TWILL = colour("28717D")
SEAM = colour("103D48")
LINEN = colour("E9DBBC")

# Waist-to-neck section: Z, outer width, front and back depth.
TORSO = [
    (.864, .005, .010, .009),
    (.881, .093, .072, .053),
    (.909, .163, .115, .079),
    (.953, .202, .134, .097),
    (1.044, .211, .147, .109),
    (1.140, .237, .162, .112),
    (1.216, .249, .150, .110),
    (1.284, .230, .111, .106),
    (1.318, .154, .080, .092),
    (1.345, .076, .067, .069),
]

# Right and left can take different poses without changing the joint layout.
# Shoulder, elbow, wrist, hand longitudinal direction.
ARMS = {
    "right": ((-.216, .002, 1.259), (-.315, -.022, 1.018), (-.290, -.215, 1.148), (.23, -.58, .78)),
    "left": ((.216, .002, 1.259), (.315, .018, .994), (.331, -.133, 1.031), (.32, -.83, .46)),
}

NECK = [
    (1.303, .079, .072, .006), (1.356, .065, .063, .006),
    (1.411, .054, .058, .008), (1.456, .057, .059, .004),
    (1.509, .070, .076, .006),
]

def torso_depth(x, z):
    width, depth, _ = interpolate(TORSO, z)
    return -depth * max(.018, 1 - (x / width)**2)**.44


def chest_weights(z):
    chest = smoothstep(.95, 1.25, z)
    return {"spine": 1-chest, "chest": chest}


def neck_weights(z):
    head = .30*smoothstep(1.415, 1.509, z)
    return {"neck": 1-head, "head": head}


def body_surfaces():
    body = Surface()

    def chest(t, u):
        z = mix(TORSO[0][0], TORSO[-1][0], t)
        angle = 2*pi*u
        width, front, back = interpolate(TORSO, z)
        x = width*sin(angle)
        y = torso_depth(x, z) if cos(angle) >= 0 else -back*cos(angle)
        fold = .0024*cos(45*x+6*z)*sin(pi*t) + .0012*cos(99*x-8*z)
        y += fold*cos(angle)**2*sin(pi*t)
        dye = tint(TEAL, TWILL, .42 + 24*fold + .04*cos(58*angle+14*t))
        # A recessed seam across the rounded underside of the jacket.
        dye = tint(dye, SEAM, .45*(1-smoothstep(.89, .936, z)))
        return (x, y, z), dye, chest_weights(z)

    body.loft(22, 36, chest)

    def neck(t, u):
        z = mix(1.303, 1.509, t)
        width, depth, center = interpolate(NECK, z)
        angle = u*2*pi
        x, y = width*sin(angle), center-depth*cos(angle)
        color = tint(SHADOW, SKIN, .61+.30*cos(angle)+.07*sin(angle*2))
        return (x, y, z), color, neck_weights(z)
    body.loft(8, 18, neck)

    def inset(v, u, shirt):
        cross = u*2-1
        seam = 1.191 + .057*abs(cross)
        z = mix(.900, seam, v) if shirt else mix(seam, 1.345, v)
        width = interpolate([(.900, .013), (1.041, .032), (1.122, .055),
                             (1.234, .078), (1.291, .074), (1.341, .066)], z)[0]
        x = cross*width
        y = torso_depth(x, z) - .007
        if shirt:
            y -= .0018*cos(73*x+6*v)
            trim = smoothstep(.97, 1, v)
            hem = 1-smoothstep(.0, .15, v)
            color = tint(LINEN, colour("CABCA1"), .15+.21*trim+.35*hem+.08*cos(57*x+5*v))
        else:
            color = tint(SKIN, LIGHT, .20*(1-cross*cross)*sin(pi*v))
        return (x, y, z), color, chest_weights(z)

    body.grid(12, 10, lambda v, u: inset(v, u, True))
    body.grid(8, 10, lambda v, u: inset(v, u, False))

    def lapel(side, v, u):
        z = mix(1.078, 1.334, v)
        inside, outside = interpolate([
            (1.078, .044, .045), (1.151, .060, .096), (1.228, .077, .143),
            (1.257, .084, .162), (1.274, .086, .135), (1.291, .082, .149),
            (1.334, .064, .091),
        ], z)
        x = side*mix(inside, outside, u)
        y = torso_depth(x, z) - .008 - .012*sin(pi*u*.86)*sin(pi*v)**.65
        color = tint(SEAM, TWILL, .48+.34*sin(pi*u) + .08*sin(v*8))
        if u > .94:
            color = tint(color, SEAM, .38)
        return (x, y, z), color, chest_weights(z)

    for side in (-1, 1):
        body.grid(14, 5, lambda v, u: lapel(side, v, u), flip=side < 0)

    def pocket(v, u):
        x = mix(.113, .196, u)
        z = 1.140 + .012*u + .016*v*sin(pi*u)**.45
        color = tint(SEAM, TWILL, .30+.4*sin(pi*v))
        return (x, torso_depth(x, z)-.004, z), color, chest_weights(z)

    body.grid(2, 12, pocket)
    return body


def necklace():
    surface = Surface()

    def sample(t, u):
        around, section = 2*pi*t, 2*pi*u
        z = 1.402-.031*cos(around)
        width, depth, center = interpolate(NECK, z)
        radius = .0031 + .0024*cos(section)
        point = ((width+radius)*sin(around), center-(depth+radius)*cos(around),
                 z+.0024*sin(section))
        return point, GOLD, neck_weights(z)

    surface.torus(28, 5, sample, flip=True)
    return surface


def sleeve_surface(side, cuff_only=False, seam=SEAM, twill=TWILL):
    sleeve = Surface()
    shoulder, elbow, wrist, _ = ARMS[side]
    sign = 1 if side == "left" else -1
    sx, sy, sz = shoulder
    ex, ey, ez = elbow
    wx, wy, wz = wrist

    def color_at(t, angle):
        wrinkle = .12*sin(47*t + 2*angle) * smoothstep(.57, .94, t)
        return tint(seam, twill, .49+.13*cos(angle)+wrinkle)

    if cuff_only:
        profile = [(0, mix(ex, wx, .83), mix(ey, wy, .83), mix(ez, wz, .83), .056, .048),
                   (.20, mix(ex, wx, .86), mix(ey, wy, .86), mix(ez, wz, .86), .061, .053),
                   (.85, mix(ex, wx, .98), mix(ey, wy, .98), mix(ez, wz, .98), .052, .044),
                   (1, wx, wy, wz, .046, .039)]
        tube(sleeve, 4, 14, profile, color_at, reference=(1, 0, 0))
        return sleeve

    def weights(t, _xyz):
        arm = smoothstep(.04, .24, t)
        forearm = smoothstep(.38, .66, t)
        return {"chest": 1-arm, f"upper_arm.{side}": arm*(1-forearm), f"forearm.{side}": forearm}

    tube(sleeve, 16, 16, [
        (0, sx-.042*sign, sy, sz, .037, .033),
        (.12, sx+.002*sign, sy, sz-.022, .077, .068),
        (.28, sx+.049*sign, sy+.013, sz-.087, .075, .068),
        (.50, ex, ey, ez, .068, .061),
        (.68, mix(ex, wx, .40), mix(ey, wy, .41), mix(ez, wz, .20), .065, .059),
        (.86, mix(ex, wx, .74), mix(ey, wy, .75), mix(ez, wz, .74), .052, .045),
        (1, mix(ex, wx, .92), mix(ey, wy, .92), mix(ez, wz, .92), .045, .037),
    ], color_at, reference=(1, 0, 0), weight_at=weights)
    return sleeve
