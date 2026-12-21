import { sign as signApplication, type SignOptions } from "@electron/osx-sign";

export default async function sign(
  options: SignOptions,
  packager: { platformSpecificBuildOptions: { identity?: string | null } },
): Promise<void> {
  // electron-builder can match "-" as a substring of a local signing identity.
  const adHoc = packager.platformSpecificBuildOptions.identity === "-";
  await signApplication({
    ...options,
    ...(adHoc && { identity: "-", identityValidation: false, preEmbedProvisioningProfile: false }),
    batchCodesignCalls: true,
  });
}
