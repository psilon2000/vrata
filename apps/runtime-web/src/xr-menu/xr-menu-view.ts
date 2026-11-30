import * as THREE from "three";

import type { AvatarPickerOption } from "../avatar/avatar-picker.js";
import { XR_MENU_ACTIONS, xrAvatarAction, type XrMenuAction, type XrMenuPage, type XrRoomMenuAction } from "./xr-menu.js";

const PANEL_WIDTH = 0.46;
const BUTTON_HEIGHT = 0.075;
const BUTTON_GAP = 0.015;
const TITLE_HEIGHT = 0.06;
const ROOM_PANEL_HEIGHT = TITLE_HEIGHT + 4 * (BUTTON_HEIGHT + BUTTON_GAP) + 2 * BUTTON_GAP;
const MENU_DISTANCE = 0.65;
const MENU_DROP = 0.12;
const CARD_WIDTH = 0.122;
const CARD_HEIGHT = 0.14;
const CARD_COLUMNS = 5;
const CARD_GAP = 0.008;
const AVATAR_PANEL_WIDTH = CARD_COLUMNS * (CARD_WIDTH + CARD_GAP) - CARD_GAP;

/** The menu button the ray points at; target resolution only, nothing is changed. */
export function resolveXrMenuHit(ray: THREE.Ray, raycaster: THREE.Raycaster, buttons: readonly THREE.Object3D[], maxDistance = 3): { action: XrMenuAction; distance: number } | null {
  raycaster.ray.copy(ray);
  for (const hit of raycaster.intersectObjects(buttons as THREE.Object3D[], false)) {
    if (hit.distance > maxDistance) break;
    const action = hit.object.userData.xrMenuAction;
    if (hit.object.visible && typeof action === "string" &&
      ((XR_MENU_ACTIONS as readonly string[]).includes(action) || action.startsWith("avatar:"))) {
      return { action: action as XrMenuAction, distance: hit.distance };
    }
  }
  return null;
}

/** Where the menu opens: in front of the head, a little lower, facing it, upright. */
export function resolveXrMenuPlacement(head: THREE.Vector3, viewDirection: THREE.Vector3): { position: THREE.Vector3; yaw: number } {
  const flat = new THREE.Vector3(viewDirection.x, 0, viewDirection.z);
  if (flat.lengthSq() < 1e-6) flat.set(0, 0, -1);
  flat.normalize();
  return {
    position: head.clone().addScaledVector(flat, MENU_DISTANCE).add(new THREE.Vector3(0, -MENU_DROP, 0)),
    // The panel's front (+Z) looks back at the head.
    yaw: Math.atan2(-flat.x, -flat.z)
  };
}

interface LabelStyle {
  background: string;
  color: string;
  size: number;
  card?: boolean;
  selected?: boolean;
}

function drawLabel(canvas: HTMLCanvasElement, text: string, style: LabelStyle, image?: HTMLImageElement): void {
  const context = canvas.getContext("2d");
  if (!context) return;
  context.clearRect(0, 0, canvas.width, canvas.height);
  context.fillStyle = style.background;
  const radius = style.card ? 16 : canvas.height * 0.3;
  context.beginPath();
  context.roundRect(4, 4, canvas.width - 8, canvas.height - 8, radius);
  context.fill();
  context.fillStyle = style.color;
  context.font = `600 ${style.size}px system-ui, sans-serif`;
  context.textAlign = "center";
  context.textBaseline = "middle";
  let size = style.size;
  while (size > 18 && context.measureText(text).width > canvas.width - 40) {
    size -= 2;
    context.font = `600 ${size}px system-ui, sans-serif`;
  }
  if (!style.card) {
    context.fillText(text, canvas.width / 2, canvas.height / 2);
    return;
  }

  context.fillText(text, canvas.width / 2, canvas.height - 22);
  const previewSize = canvas.height - 55;
  const previewX = (canvas.width - previewSize) / 2;
  if (image?.naturalWidth) {
    const crop = Math.min(image.naturalWidth, image.naturalHeight);
    context.drawImage(image, (image.naturalWidth - crop) / 2, (image.naturalHeight - crop) / 2, crop, crop,
      previewX, 10, previewSize, previewSize);
  } else {
    context.fillStyle = "#1a3650";
    context.fillRect(previewX, 10, previewSize, previewSize);
    context.fillStyle = style.color;
    context.font = "600 58px system-ui, sans-serif";
    context.fillText(text.slice(0, 1), canvas.width / 2, 10 + previewSize / 2);
  }
  if (style.selected) {
    context.fillStyle = "#176d71";
    context.beginPath();
    context.arc(canvas.width - 24, 24, 16, 0, Math.PI * 2);
    context.fill();
    context.strokeStyle = "#ffffff";
    context.lineWidth = 3;
    context.beginPath();
    context.moveTo(canvas.width - 31, 24);
    context.lineTo(canvas.width - 26, 29);
    context.lineTo(canvas.width - 17, 19);
    context.stroke();
  }
}

interface LabelPlane {
  mesh: THREE.Mesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial>;
  canvas: HTMLCanvasElement;
  texture: THREE.CanvasTexture;
  drawn: string;
}

function createLabelPlane(width: number, height: number, pixelWidth = 512): LabelPlane {
  const canvas = document.createElement("canvas");
  canvas.width = pixelWidth;
  canvas.height = Math.round(pixelWidth * height / width);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(width, height), new THREE.MeshBasicMaterial({ map: texture, transparent: true, depthTest: false }));
  mesh.renderOrder = 1000;
  return { mesh, canvas, texture, drawn: "" };
}

export interface XrMenuView {
  group: THREE.Group;
  buttons: readonly THREE.Object3D[];
  placeInFront(camera: THREE.Camera): void;
  setVisible(visible: boolean): void;
  setPage(page: XrMenuPage, seated: boolean, options: readonly AvatarPickerOption[]): boolean;
  /** World centers of the buttons, for diagnostics and browser tests. */
  buttonCenters(): Record<string, { x: number; y: number; z: number }>;
  render(input: { title: string; labels: Record<XrRoomMenuAction, string>; hovered: XrMenuAction | null; selectedAvatarId: string | null; armed: boolean; ray: THREE.Ray | null; hitDistance: number | null }): void;
  dispose(): void;
}

export function createXrMenuView(): XrMenuView {
  const group = new THREE.Group();
  group.name = "xr-menu";
  group.visible = false;
  const backdrop = new THREE.Mesh(new THREE.PlaneGeometry(1, 1),
    new THREE.MeshBasicMaterial({ color: 0x08111f, transparent: true, opacity: 0.88, depthTest: false }));
  backdrop.renderOrder = 999;
  group.add(backdrop);
  const title = createLabelPlane(PANEL_WIDTH, TITLE_HEIGHT);
  group.add(title.mesh);
  const roomButtons = new Map<XrRoomMenuAction, LabelPlane>();
  for (const action of XR_MENU_ACTIONS) {
    const label = createLabelPlane(PANEL_WIDTH - 0.02, BUTTON_HEIGHT);
    label.mesh.userData.xrMenuAction = action;
    label.mesh.name = `xr-menu-${action}`;
    group.add(label.mesh);
    roomButtons.set(action, label);
  }
  const cards: { option: AvatarPickerOption; plane: LabelPlane; image?: HTMLImageElement }[] = [];
  let cardOptions: readonly AvatarPickerOption[] | null = null;
  let layoutSeated = false;
  let layoutPage: XrMenuPage | undefined;
  let layoutOptions: readonly AvatarPickerOption[] | undefined;
  let visibleButtons: THREE.Object3D[] = [];
  // The menu draws its own pointer: the room's aim ray rests while the menu is open.
  const pointer = new THREE.Line(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3(0, 0, -1)]),
    new THREE.LineBasicMaterial({ color: 0x8be9fd, depthTest: false }));
  pointer.renderOrder = 1001;
  pointer.frustumCulled = false;
  pointer.visible = false;
  const pointerRoot = new THREE.Group();
  pointerRoot.name = "xr-menu-pointer";
  pointerRoot.add(pointer);

  function update(plane: LabelPlane, text: string, style: LabelStyle, image?: HTMLImageElement): void {
    const preview = image?.complete ? image : undefined;
    const key = `${text}|${style.background}|${style.selected ?? false}|${preview?.naturalWidth ?? 0}`;
    if (plane.drawn === key) return;
    drawLabel(plane.canvas, text, style, preview);
    plane.texture.needsUpdate = true;
    plane.drawn = key;
  }

  function disposePlane(plane: LabelPlane): void {
    plane.mesh.removeFromParent();
    plane.texture.dispose();
    plane.mesh.geometry.dispose();
    plane.mesh.material.dispose();
  }

  function clearCards(): void {
    for (const { plane } of cards) disposePlane(plane);
    cards.length = 0;
    cardOptions = null;
  }

  return {
    group,
    get buttons() { return visibleButtons; },
    setPage(page, seated, options) {
      if (page === layoutPage && seated === layoutSeated && options === layoutOptions) return false;
      layoutPage = page;
      layoutSeated = seated;
      layoutOptions = options;
      if (cardOptions !== options) clearCards();
      const avatars = page === "avatars";
      if (avatars && !cardOptions) {
        cardOptions = options;
        for (const option of options) {
          const plane = createLabelPlane(CARD_WIDTH, CARD_HEIGHT, 192);
          plane.mesh.userData.xrMenuAction = xrAvatarAction(option.avatarId);
          group.add(plane.mesh);
          let image: HTMLImageElement | undefined;
          if (option.thumbnailUrl) {
            image = new Image();
            image.crossOrigin = "anonymous";
            image.src = option.thumbnailUrl;
          }
          cards.push({ option, plane, image });
        }
      }

      const actions: readonly XrRoomMenuAction[] = avatars ? ["close"] : XR_MENU_ACTIONS.filter(action =>
        (action !== "stand" || seated) && (action !== "avatars" || options.length > 0));
      const cardRows = avatars ? Math.ceil(cards.length / CARD_COLUMNS) : 0;
      const cardSpace = cardRows * (CARD_HEIGHT + CARD_GAP);
      const panelHeight = TITLE_HEIGHT + cardSpace + actions.length * (BUTTON_HEIGHT + BUTTON_GAP) + BUTTON_GAP * 2;
      backdrop.scale.set((avatars ? AVATAR_PANEL_WIDTH : PANEL_WIDTH) + 0.03, panelHeight, 1);
      // A catalog can finish loading with a controller already pointing at the room menu.
      const top = (avatars ? panelHeight : ROOM_PANEL_HEIGHT) / 2 - BUTTON_GAP;
      backdrop.position.y = avatars ? 0 : (ROOM_PANEL_HEIGHT - panelHeight) / 2;
      title.mesh.position.set(0, top - TITLE_HEIGHT / 2, 0.001);
      const buttonTop = top - TITLE_HEIGHT - BUTTON_GAP;
      visibleButtons = [];
      for (const [action, plane] of roomButtons) {
        const index = actions.indexOf(action);
        plane.mesh.visible = index >= 0;
        if (index < 0) continue;
        plane.mesh.position.set(0, buttonTop - cardSpace - index * (BUTTON_HEIGHT + BUTTON_GAP) - BUTTON_HEIGHT / 2, 0.002);
        visibleButtons.push(plane.mesh);
      }
      cards.forEach(({ plane }, index) => {
        plane.mesh.visible = avatars;
        if (!avatars) return;
        const column = index % CARD_COLUMNS;
        const row = Math.floor(index / CARD_COLUMNS);
        plane.mesh.position.set(
          (column - (CARD_COLUMNS - 1) / 2) * (CARD_WIDTH + CARD_GAP),
          buttonTop - row * (CARD_HEIGHT + CARD_GAP) - CARD_HEIGHT / 2, 0.002);
        visibleButtons.push(plane.mesh);
      });
      group.updateMatrixWorld(true);
      return true;
    },
    placeInFront(camera) {
      const head = camera.getWorldPosition(new THREE.Vector3());
      const placement = resolveXrMenuPlacement(head, camera.getWorldDirection(new THREE.Vector3()));
      group.position.copy(placement.position);
      group.rotation.set(0, placement.yaw, 0);
      group.updateMatrixWorld(true);
      if (pointerRoot.parent !== group.parent && group.parent) group.parent.add(pointerRoot);
    },
    buttonCenters() {
      const centers: ReturnType<XrMenuView["buttonCenters"]> = {};
      for (const button of visibleButtons) {
        const center = button.getWorldPosition(new THREE.Vector3());
        centers[button.userData.xrMenuAction] = { x: Number(center.x.toFixed(3)), y: Number(center.y.toFixed(3)), z: Number(center.z.toFixed(3)) };
      }
      return centers;
    },
    setVisible(visible) {
      group.visible = visible;
      if (!visible) pointer.visible = false;
    },
    render(input) {
      update(title, input.title, { background: "rgba(0,0,0,0)", color: "#9fb3c8", size: 34 });
      for (const [action, plane] of roomButtons) {
        if (!plane.mesh.visible) continue;
        const hovered = input.hovered === action;
        const danger = action === "leave";
        update(plane, input.labels[action], {
          background: hovered ? (danger ? "#b3261e" : "#2f6fde") : danger && input.armed ? "#7a1d17" : "rgba(255,255,255,0.12)",
          color: "#ffffff",
          size: 40
        });
      }
      if (layoutPage === "avatars") {
        for (const { option, plane, image } of cards) {
          const selected = option.avatarId === input.selectedAvatarId;
          const hovered = input.hovered === xrAvatarAction(option.avatarId);
          update(plane, option.label, {
            background: hovered ? "#2f6fde" : selected ? "#176d71" : "#23384d",
            color: "#ffffff",
            size: 30,
            card: true,
            selected
          }, image);
        }
      }
      pointer.visible = Boolean(input.ray) && group.visible;
      if (input.ray) {
        const length = input.hitDistance ?? 1.2;
        pointerRoot.position.copy(input.ray.origin);
        pointerRoot.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, -1), input.ray.direction.clone().normalize());
        pointer.scale.set(1, 1, length);
      }
    },
    dispose() {
      pointerRoot.removeFromParent();
      group.removeFromParent();
      clearCards();
      for (const plane of [title, ...roomButtons.values()]) disposePlane(plane);
      backdrop.geometry.dispose();
      (backdrop.material as THREE.Material).dispose();
      pointer.geometry.dispose();
      (pointer.material as THREE.Material).dispose();
    }
  };
}
