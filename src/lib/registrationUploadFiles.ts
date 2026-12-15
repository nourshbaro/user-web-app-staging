import type { ApiTransport } from "@/services/api";
import type { RegistrationUploadFiles } from "@/lib/registrationUpload";

// Web never attaches registration documents (RegistrationDocuments.web.tsx
// renders nothing), so this platform has no document files to prepare.
const unavailable = () => {
  throw new Error("Registration documents are not available on this platform.");
};

export const registrationUploadFiles: RegistrationUploadFiles<never> = {
  sizeOf: unavailable,
  readRange: unavailable,
  createRequestDirectory: unavailable,
  copyInto: unavailable,
  removeDirectory: () => {},
};

export const registrationUploadTransport: ApiTransport | undefined = undefined;
