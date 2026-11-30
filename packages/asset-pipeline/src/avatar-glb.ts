import { createHash } from "node:crypto";

import { Logger, NodeIO, type Accessor, type Document, type GLTF } from "@gltf-transform/core";
import { validateBytes } from "gltf-validator";

import { avatarPackBudgets } from "./validator.js";

interface AvatarGlb {
  digest: string;
  gltf: GLTF.IGLTF;
  document: Document;
}

const jointParents = {
  root: "humanoid-v1",
  spine: "root",
  chest: "spine",
  neck: "chest",
  head: "neck",
  "upper_arm.left": "chest",
  "forearm.left": "upper_arm.left",
  "hand.left": "forearm.left",
  "upper_arm.right": "chest",
  "forearm.right": "upper_arm.right",
  "hand.right": "forearm.right"
};

export async function openAvatarGlb(bytes: Uint8Array): Promise<AvatarGlb> {
  const { issues } = await validateBytes(bytes, { format: "glb" });
  const structuralErrors = issues.messages.filter(({ severity, code }) => severity === 0 || code === "UNSUPPORTED_EXTENSION");
  if (issues.numErrors || structuralErrors.length) {
    const locations = structuralErrors.slice(0, 5).map(({ code, pointer }) => pointer ? `${code}@${pointer}` : code);
    throw new Error(`invalid_glb:${locations.join(",")}`);
  }

  // The release uses embedded resources. Decoding the accessors also reads the morph and bind data.
  const io = new NodeIO().setLogger(new Logger(Logger.Verbosity.SILENT));
  const jsonDocument = await io.binaryToJSON(bytes);
  return {
    digest: createHash("sha256").update(bytes).digest("hex"),
    gltf: jsonDocument.json,
    document: await io.readJSON(jsonDocument)
  };
}

function descendants(nodes: GLTF.INode[], roots: number[]): number[] {
  const result: number[] = [];
  const pending = [...roots].reverse();
  while (pending.length) {
    const index = pending.pop()!;
    result.push(index);
    pending.push(...[...(nodes[index].children ?? [])].reverse());
  }
  return result;
}

function addMaterialTextures(value: unknown, textures: Set<number>): void {
  if (!value || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (key === "extras") continue;
    if (key.endsWith("Texture") && child && typeof child === "object" && "index" in child && typeof child.index === "number") {
      textures.add(child.index);
    } else {
      addMaterialTextures(child, textures);
    }
  }
}

function hasJointWeights(primitive: GLTF.IMeshPrimitive, accessors: Accessor[], joint: number): boolean {
  const joints = accessors[primitive.attributes.JOINTS_0]?.getArray();
  const weights = accessors[primitive.attributes.WEIGHTS_0]?.getArray();
  return weights != null && (joints?.some((id: number, offset: number) => id === joint && weights[offset] > 0) ?? false);
}

function inspectSkin(model: AvatarGlb, skinIndex: number, nodesByName: Map<string, number>, parents: Map<number, number>): string {
  const { gltf, document } = model;
  const nodes = gltf.nodes!;
  const skin = gltf.skins![skinIndex];
  const joints = new Set(skin.joints);
  for (const [jointName, parentName] of Object.entries(jointParents)) {
    const joint = nodesByName.get(jointName);
    if (joint === undefined || !joints.has(joint) || parents.get(joint) !== nodesByName.get(parentName)) {
      throw new Error(`invalid_glb_joint:${jointName}`);
    }
  }
  const binds = document.getRoot().listSkins()[skinIndex].getInverseBindMatrices();
  // Compare by joint name, independent of node order and skin-local joint indices.
  return JSON.stringify([...skin.joints, nodesByName.get("humanoid-v1")!].map((index, bindIndex) => {
    const { name, matrix, translation, rotation, scale } = nodes[index];
    // A shared pack can put the same rig under differently named preset containers.
    const parent = bindIndex < skin.joints.length ? parents.get(index) : undefined;
    return {
      name: name ?? "",
      parent: parent === undefined ? null : nodes[parent].name,
      transform: matrix ?? [translation ?? [0, 0, 0], rotation ?? [0, 0, 0, 1], scale ?? [1, 1, 1]],
      bind: bindIndex < skin.joints.length ? binds?.getElement(bindIndex, []) : undefined
    };
  }).sort((a, b) => a.name.localeCompare(b.name)));
}

export function inspectAvatarPreset(model: AvatarGlb, avatarId: string, packed: boolean, requirePresetTag: boolean) {
  const { gltf, document } = model;
  const nodes = gltf.nodes ?? [];
  const roots = gltf.scenes?.[gltf.scene ?? 0]?.nodes ?? [];
  const sceneNodes = descendants(nodes, roots);
  // Match GLTFLoader's scene lookup: name first, then a group tagged with the preset ID.
  const binding = packed
    ? sceneNodes.find((index) => nodes[index].name === avatarId)
      ?? sceneNodes.find((index) => nodes[index].mesh === undefined && nodes[index].extras?.preset === avatarId)
    : undefined;
  if (packed && binding === undefined) throw new Error("missing_glb_preset");
  const active = binding === undefined ? sceneNodes : descendants(nodes, [binding]);
  const activeSet = new Set(active);
  const parents = new Map<number, number>();
  const nodesByName = new Map<string, number>();
  for (const index of active) {
    const node = nodes[index];
    if (node.name) {
      if (nodesByName.has(node.name) && (Object.hasOwn(jointParents, node.name) || ["humanoid-v1", "Palm.left", "Palm.right"].includes(node.name))) {
        throw new Error(`duplicate_glb_node:${node.name}`);
      }
      nodesByName.set(node.name, index);
    }
    for (const child of node.children ?? []) parents.set(child, index);
  }
  const rig = nodes[nodesByName.get("humanoid-v1") ?? -1];
  if (!rig || (requirePresetTag && rig.extras?.preset !== avatarId)
    || (rig.extras?.rig !== undefined && rig.extras.rig !== avatarPackBudgets.supportedRig)
    || (rig.extras?.preset !== undefined && rig.extras.preset !== avatarId)) {
    throw new Error("invalid_glb_rig_or_preset_tag");
  }

  let triangleCount = 0;
  let hasFaceMorphs = false;
  const materials = new Set<number | undefined>();
  const skins = new Set<number>();
  const accessors = document.getRoot().listAccessors();
  for (const index of active) {
    const node = nodes[index];
    if (node.mesh === undefined) continue;
    const mesh = gltf.meshes![node.mesh];
    if (node.extensions?.EXT_mesh_gpu_instancing) throw new Error("unsupported_glb_instancing");
    const skin = node.skin === undefined ? undefined : gltf.skins![node.skin];
    if (node.skin !== undefined) skins.add(node.skin);
    for (const primitive of mesh.primitives) {
      if (primitive.extensions?.KHR_materials_variants) throw new Error("unsupported_glb_material_variants");
      const elementCount = gltf.accessors![primitive.indices ?? primitive.attributes.POSITION].count;
      const mode = primitive.mode ?? 4;
      if (mode < 4) throw new Error("unsupported_glb_primitive_mode");
      triangleCount += mode === 4 ? elementCount / 3 : elementCount - 2;
      materials.add(primitive.material);
      const targetNames = mesh.extras?.targetNames;
      if (skin && Array.isArray(targetNames) && hasJointWeights(primitive, accessors, skin.joints.indexOf(nodesByName.get("head")!))) {
        hasFaceMorphs ||= avatarPackBudgets.requiredMorphTargets.every((name) => {
          const target = primitive.targets?.[targetNames.indexOf(name)];
          return target?.POSITION !== undefined && accessors[target.POSITION].getArray()?.some((delta: number) => delta !== 0);
        });
      }
    }
  }
  if (!triangleCount || !skins.size) throw new Error("missing_glb_skinned_geometry");
  if (!hasFaceMorphs) throw new Error("missing_glb_face_morphs");
  for (const side of ["left", "right"]) {
    const palm = nodes[nodesByName.get(`Palm.${side}`) ?? -1];
    if (palm?.mesh === undefined || palm.skin === undefined) throw new Error(`missing_glb_skinned_palm:Palm.${side}`);
    const joint = gltf.skins![palm.skin].joints.indexOf(nodesByName.get(`hand.${side}`)!);
    if (!gltf.meshes![palm.mesh].primitives.some((primitive) => hasJointWeights(primitive, accessors, joint))) {
      throw new Error(`missing_glb_wrist_weights:Palm.${side}`);
    }
  }
  const signatures = new Set<string>();
  for (const skinIndex of skins) {
    if (!gltf.skins![skinIndex].joints.every((index) => activeSet.has(index))) {
      throw new Error("glb_skin_outside_preset");
    }
    signatures.add(inspectSkin(model, skinIndex, nodesByName, parents));
  }
  if (signatures.size !== 1) throw new Error("mismatched_glb_skins");

  const joints = new Set([...skins].flatMap((index) => gltf.skins![index].joints));
  const hasIdle = gltf.animations?.some((animation) => animation.name === "idle" && animation.channels.some(({ target, sampler }) =>
    target.node !== undefined && joints.has(target.node) && target.path !== "weights"
    && gltf.accessors![animation.samplers[sampler].input].count >= 2
  ));
  if (!hasIdle) throw new Error("missing_glb_idle_clip");

  const textures = new Set<number>();
  for (const material of materials) {
    if (material !== undefined) addMaterialTextures(gltf.materials![material], textures);
  }
  return {
    binding: `${model.digest}:${binding ?? "scene"}`,
    skeletonSignature: [...signatures][0],
    triangleCount,
    materialCount: materials.size,
    textureCount: textures.size
  };
}
