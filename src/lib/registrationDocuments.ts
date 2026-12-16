export type DocumentType = "civil_id" | "passport";
export type DocumentSide = "front" | "back";

export const DOCUMENT_SIDES: Record<DocumentType, readonly DocumentSide[]> = {
  civil_id: ["front", "back"],
  passport: ["front"],
};

export const MAX_DOCUMENT_BYTES = 3.5 * 1024 * 1024;
/** Combined JPEG bytes of one registration (docs/REGISTRATION_DOCUMENTS.md: 7 MiB). */
export const MAX_DOCUMENT_TOTAL_BYTES = 7 * 1024 * 1024;

export type DocumentPhoto = {
  uri: string;
  dispose: () => void;
};

export type RegistrationDocument =
  | { type: "civil_id"; front: DocumentPhoto; back: DocumentPhoto }
  | { type: "passport"; front: DocumentPhoto };

type Photos = Partial<Record<DocumentSide, DocumentPhoto>>;
type Ticket = { side: DocumentSide; id: number };
type Draft = {
  expanded: boolean;
  type: DocumentType | null;
  photos: Photos;
  pending: Partial<Record<DocumentSide, number>>;
};

const empty: Draft = { expanded: false, type: null, photos: {}, pending: {} };

export function documentRequirement({ type, photos, pending }: Draft) {
  if (!type) return null;
  for (const side of DOCUMENT_SIDES[type]) {
    if (pending[side]) return "pending";
    if (!photos[side]) return side;
  }
  return null;
}

export function documentSlot(type: DocumentType, side: DocumentSide) {
  return type === "passport" ? "registrationDoc.passportPage"
    : side === "front" ? "registrationDoc.front" : "registrationDoc.back";
}

export function documentGuide(width: number, height: number, type: DocumentType) {
  const passport = type === "passport";
  const ratio = passport ? 1.42 : 1.59;
  const guideWidth = Math.min(width * (passport ? 0.87 : 0.75), height * (passport ? 0.83 : 0.68) * ratio);
  return { width: guideWidth, height: guideWidth / ratio };
}

/** Owns one form's drafts and defers disposal of files borrowed by an active request. */
export function createRegistrationDocuments() {
  let draft = empty;
  let nextTicket = 0;
  let borrowed: RegistrationDocument | null = null;
  const retired = new Set<DocumentPhoto>();
  const listeners = new Set<() => void>();

  const update = (next: Draft) => {
    if (draft === next) return;
    draft = next;
    for (const listener of listeners) listener();
  };
  const dispose = (photo: DocumentPhoto | undefined) => {
    if (!photo) return;
    if (borrowed && (photo === borrowed.front || (borrowed.type === "civil_id" && photo === borrowed.back))) {
      retired.add(photo);
    } else {
      photo.dispose();
    }
  };
  const clear = () => {
    for (const photo of Object.values(draft.photos)) dispose(photo);
    update(empty);
  };
  const isCurrent = (ticket: Ticket) => draft.pending[ticket.side] === ticket.id;

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    snapshot: () => draft,
    open() {
      if (!draft.expanded) update({ ...draft, expanded: true });
    },
    clear,
    select(type: DocumentType) {
      if (type === draft.type) return;
      for (const photo of Object.values(draft.photos)) dispose(photo);
      update({ ...empty, expanded: true, type });
    },
    remove(side: DocumentSide) {
      dispose(draft.photos[side]);
      update({
        ...draft,
        photos: { ...draft.photos, [side]: undefined },
        pending: { ...draft.pending, [side]: undefined },
      });
    },
    begin(side: DocumentSide): Ticket | null {
      if (!draft.type || !DOCUMENT_SIDES[draft.type].includes(side) || borrowed) return null;
      const id = ++nextTicket;
      update({ ...draft, pending: { ...draft.pending, [side]: id } });
      return { side, id };
    },
    isCurrent,
    finish(ticket: Ticket, photo?: DocumentPhoto) {
      if (!isCurrent(ticket)) {
        photo?.dispose();
        return false;
      }
      const { side } = ticket;
      if (photo) dispose(draft.photos[side]);
      update({
        ...draft,
        photos: photo ? { ...draft.photos, [side]: photo } : draft.photos,
        pending: { ...draft.pending, [side]: undefined },
      });
      return true;
    },
    borrow() {
      const { type, photos: { front, back } } = draft;
      if (borrowed || documentRequirement(draft) || !type || !front) return null;
      const document: RegistrationDocument | null = type === "passport" ? { type, front }
        : back ? { type, front, back } : null;
      if (!document) return null;
      borrowed = document;
      return {
        document,
        release() {
          if (borrowed !== document) return;
          borrowed = null;
          for (const photo of retired) photo.dispose();
          retired.clear();
        },
      };
    },
  };
}

export type RegistrationDocumentsController = ReturnType<typeof createRegistrationDocuments>;

/**
 * Publishes a photo confirmed in the camera. In the Civil ID camera flow the
 * back is reserved before the front is published, so the front's ticket stays
 * current until the hand-off and the open camera continues to the back without
 * closing. Returns that back ticket, or null when capture is finished.
 */
export function confirmCameraPhoto(
  controller: RegistrationDocumentsController,
  ticket: Ticket,
  photo: DocumentPhoto,
  continueToBack: boolean,
): Ticket | null {
  const draft = controller.snapshot();
  const back = continueToBack && ticket.side === "front" && draft.type === "civil_id"
    && controller.isCurrent(ticket) && !draft.photos.back ? controller.begin("back") : null;
  const accepted = controller.finish(ticket, photo);
  if (back && accepted) return back;
  if (back) controller.finish(back);
  return null;
}

/**
 * A selected type with no photo and nothing in progress would block
 * registration with nothing to show, so it returns to "no document".
 * Never removes a photo: it acts only when there is none.
 */
export function clearIfEmpty(controller: RegistrationDocumentsController) {
  const { type, photos, pending } = controller.snapshot();
  if (type && DOCUMENT_SIDES[type].every((side) => !photos[side] && !pending[side])) controller.clear();
}
