declare module "gltf-validator" {
  export function validateBytes(bytes: Uint8Array, options: { format: "glb" }): Promise<{
    issues: {
      numErrors: number;
      messages: Array<{ severity: number; code: string; pointer?: string }>;
    };
  }>;
}
