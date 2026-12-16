import { Image } from "expo-image";
import * as ImagePicker from "expo-image-picker";
import { useRef, useState, useSyncExternalStore } from "react";
import { ActivityIndicator, Keyboard, Modal, Pressable, StyleSheet, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { SymbolView } from "expo-symbols";
import { AppText } from "@/components/foundation";
import { Button, useTheme } from "@/components/ui";
import { useI18n } from "@/i18n/I18nProvider";
import {
  clearIfEmpty,
  confirmCameraPhoto,
  DOCUMENT_SIDES,
  documentRequirement,
  documentSlot,
  type DocumentSide,
  type DocumentType,
  type RegistrationDocumentsController,
} from "@/lib/registrationDocuments";
import { DocumentImageError } from "@/lib/registrationImagePolicy";
import { discardDocumentSource, prepareDocumentPhoto } from "@/lib/registrationImage";
import { DocumentActionSheet, type DocumentAction, type DocumentSheetAction } from "./DocumentActionSheet";
import { RegistrationDocumentCamera } from "./RegistrationDocumentCamera";

type Props = { controller: RegistrationDocumentsController; disabled: boolean };
type CameraTicket = NonNullable<ReturnType<RegistrationDocumentsController["begin"]>>;
/** Which v3 action sheet is showing: adding a new document, or acting on one side of it. */
type Sheet = { kind: "add" } | { kind: "side"; side: DocumentSide } | null;

const icons = {
  camera: { ios: "camera", android: "photo_camera", web: "photo_camera" },
  gallery: { ios: "photo", android: "image", web: "image" },
  document: { ios: "doc.text", android: "description", web: "description" },
  check: { ios: "checkmark", android: "check", web: "check" },
  plus: { ios: "plus", android: "add", web: "add" },
  close: { ios: "xmark", android: "close", web: "close" },
} as const;

/**
 * v3 Register identity document. Presentation only: the draft, its tickets and
 * file ownership stay with `controller` (createRegistrationDocuments); capture,
 * picking and image preparation are the production camera and pipeline.
 * Closing any sheet (Cancel, backdrop, Android Back) changes nothing attached.
 */
export default function RegistrationDocuments({ controller, disabled }: Props) {
  const { t } = useI18n();
  const { colors } = useTheme();
  const draft = useSyncExternalStore(controller.subscribe, controller.snapshot);
  const [camera, setCamera] = useState<CameraTicket | null>(null);
  const [preview, setPreview] = useState<DocumentSide | null>(null);
  const [issue, setIssue] = useState<DocumentImageError["reason"] | null>(null);
  const [sheet, setSheet] = useState<Sheet>(null);
  // The type is only a choice in the add sheet until an action starts; then the controller owns it.
  const [addType, setAddType] = useState<DocumentType>("civil_id");
  const pickerOpen = useRef(false);
  // Civil ID camera flow: after the front is confirmed, continue to the back (v3 "Step 2 of 2").
  const continueToBack = useRef(false);
  const requirement = documentRequirement(draft);
  const type = draft.type;
  const hasDocument = type !== null && DOCUMENT_SIDES[type].some((side) => draft.photos[side] || draft.pending[side]);

  const settle = () => clearIfEmpty(controller);

  const choose = async (side: DocumentSide, reserved?: CameraTicket) => {
    if (pickerOpen.current || disabled || (reserved && !controller.isCurrent(reserved))) {
      if (reserved) controller.finish(reserved);
      settle();
      return;
    }
    const ticket = reserved ?? controller.begin(side);
    if (!ticket) return settle();
    pickerOpen.current = true;
    setIssue(null);
    try {
      // System photo picker grants access to the selected item. No broad
      // library permission, editing or picker-side compression is requested.
      const result = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ["images"], allowsEditing: false, allowsMultipleSelection: false,
        quality: 1, base64: false, exif: false,
        preferredAssetRepresentationMode: ImagePicker.UIImagePickerPreferredAssetRepresentationMode.Current,
      });
      const asset = result.assets?.[0];
      if (!asset) {
        controller.finish(ticket);
        return;
      }
      if (!controller.isCurrent(ticket)) {
        discardDocumentSource(asset.uri, "picker");
        return;
      }
      controller.finish(ticket, await prepareDocumentPhoto(asset.uri, "picker"));
    } catch (error) {
      if (controller.finish(ticket)) setIssue(error instanceof DocumentImageError ? error.reason : "unreadable");
    } finally {
      pickerOpen.current = false;
      settle();
    }
  };

  const openCamera = (side: DocumentSide) => {
    Keyboard.dismiss();
    setIssue(null);
    const ticket = controller.begin(side);
    if (ticket) setCamera(ticket);
    else settle();
  };

  /** Starts a new document of the type chosen in the add sheet. Only reachable while no document is attached. */
  const start = (source: "camera" | "gallery") => {
    setIssue(null);
    setPreview(null);
    controller.select(addType);
    continueToBack.current = source === "camera" && addType === "civil_id";
    if (source === "camera") openCamera("front");
    else void choose("front");
  };

  const remove = (side: DocumentSide) => {
    setIssue(null);
    if (preview === side) setPreview(null);
    controller.remove(side);
    settle();
  };

  const removeDocument = () => {
    setIssue(null);
    setPreview(null);
    continueToBack.current = false;
    controller.clear();
  };

  const chipLabel = (side: DocumentSide) =>
    t(type === "passport" ? "registrationDoc.chipPage" : side === "front" ? "registrationDoc.chipFront" : "registrationDoc.chipBack");

  /** What the open sheet offers; presentation only; `runAction` performs the choice. */
  const sheetActions = (): DocumentSheetAction[] => {
    const capture = { key: "camera", label: t("registrationDoc.capture"), icon: icons.camera } as const;
    const gallery = { key: "gallery", label: t("registrationDoc.gallery"), icon: icons.gallery } as const;
    const removePhoto = { key: "remove", label: t("registrationDoc.remove"), tone: "strong" } as const;
    if (!sheet) return [];
    if (sheet.kind === "add") return [capture, gallery];
    if (draft.pending[sheet.side]) return [removePhoto];
    if (!draft.photos[sheet.side]) return [capture, gallery];
    return [
      { key: "view", label: t("registrationDoc.view") },
      { key: "retake", label: t("registrationDoc.retake"), icon: icons.camera },
      { key: "replace", label: t("registrationDoc.replace"), icon: icons.gallery },
      removePhoto,
    ];
  };

  /** Runs a sheet choice for the sheet it was chosen from (on iOS this happens after the sheet has closed). */
  const runAction = (from: Sheet, action: DocumentAction) => {
    if (!from) return;
    if (from.kind === "add") {
      if (action === "camera" || action === "gallery") start(action);
      return;
    }
    const { side } = from;
    if (action === "view") setPreview(side);
    else if (action === "camera" || action === "retake") openCamera(side);
    else if (action === "gallery" || action === "replace") void choose(side);
    else if (action === "remove") remove(side);
  };

  const requirementText = requirement === "pending" ? t("registrationDoc.preparing")
    : requirement && type ? t("registrationDoc.missing", { side: t(documentSlot(type, requirement)) })
    : null;

  return (
    <View style={styles.wrap}>
      <AppText accessibilityRole="header" variant="meta" tone="muted" style={styles.label}>{t("registrationDoc.title")}</AppText>
      {!hasDocument || !type ? (
        // v3 Register: a dashed "Add Civil ID or passport" card opens the document action sheet.
        <Pressable
          style={({ pressed }) => [
            styles.addCard,
            { borderColor: colors.border, backgroundColor: colors.surface, opacity: disabled ? 0.55 : 1 },
            pressed && !disabled && styles.pressed,
          ]}
          accessibilityRole="button"
          accessibilityHint={t("registrationDoc.addHint")}
          aria-expanded={sheet?.kind === "add"}
                    disabled={disabled}
          aria-disabled={disabled}
          onPress={() => { Keyboard.dismiss(); setSheet({ kind: "add" }); }}
        >
          <View style={[styles.iconTile, { backgroundColor: colors.tones.neutral.bg }]} accessible={false} importantForAccessibility="no-hide-descendants">
            <SymbolView accessible={false} name={icons.camera} size={22} tintColor={colors.actionPrimary} fallback={<View />} />
          </View>
          <View style={styles.cardText}>
            <AppText variant="bodyStrong">{t("registrationDoc.add")}</AppText>
            <AppText variant="meta" tone="muted">{t("registrationDoc.addHint")}</AppText>
          </View>
        </Pressable>
      ) : (
        // v3 selected document: icon tile, name, requirement meta and a remove control, then one chip per required side.
        <View style={[styles.docCard, { borderColor: colors.border, backgroundColor: colors.surface, opacity: disabled ? 0.55 : 1 }]}>
          <View style={styles.docRow}>
            <View style={[styles.iconTile, { backgroundColor: colors.surfaceSecondary }]} accessible={false} importantForAccessibility="no-hide-descendants">
              <SymbolView accessible={false} name={icons.document} size={20} tintColor={colors.brandInk} fallback={<View />} />
            </View>
            <View style={styles.cardText}>
              <AppText variant="bodyStrong">{t(type === "civil_id" ? "registrationDoc.civilId" : "registrationDoc.passport")}</AppText>
              <AppText variant="meta" tone="muted">{t(type === "civil_id" ? "registrationDoc.civilIdMeta" : "registrationDoc.passportMeta")}</AppText>
            </View>
            <Pressable
              onPress={removeDocument}
              disabled={disabled}
              aria-disabled={disabled}
              accessibilityRole="button"
              accessibilityLabel={t("registrationDoc.removeDocument")}
              hitSlop={4}
              style={({ pressed }) => [styles.removeButton, pressed && { backgroundColor: colors.surfaceSecondary }]}
            >
              <SymbolView accessible={false} name={icons.close} size={16} tintColor={colors.textMuted} fallback={<AppText tone="muted">✕</AppText>} />
            </Pressable>
          </View>
          <View style={styles.chips}>
            {DOCUMENT_SIDES[type].map((side) => {
              const photo = draft.photos[side];
              const busy = Boolean(draft.pending[side]);
              const label = photo || busy ? chipLabel(side) : t("registrationDoc.addSide", { side: chipLabel(side) });
              const status = busy ? t("registrationDoc.preparingShort") : photo ? t("registrationDoc.attached") : undefined;
              return (
                <Pressable
                  key={side}
                  onPress={() => { setIssue(null); setSheet({ kind: "side", side }); }}
                  disabled={disabled}
                  aria-disabled={disabled}
                  aria-busy={busy}
                                    accessibilityRole="button"
                  accessibilityLabel={status ? `${label}, ${status}` : label}
                  style={({ pressed }) => [
                    styles.chip,
                    photo || busy
                      ? { backgroundColor: colors.surfaceSecondary, borderColor: colors.surfaceSecondary }
                      : { borderColor: colors.border, borderStyle: "dashed" as const },
                    pressed && !disabled && styles.pressed,
                  ]}
                >
                  {busy ? (
                    <ActivityIndicator size="small" color={colors.textMuted} accessibilityElementsHidden importantForAccessibility="no" />
                  ) : (
                    <SymbolView accessible={false} name={photo ? icons.check : icons.plus} size={16}
                      tintColor={photo ? colors.success : colors.actionPrimary} fallback={<View />} />
                  )}
                  <AppText variant="body" numberOfLines={1} style={styles.chipText}>{label}</AppText>
                </Pressable>
              );
            })}
          </View>
        </View>
      )}
      {(issue || (hasDocument && requirementText)) && (
        <AppText tone={issue ? "danger" : "muted"} variant="meta" style={styles.message}
          accessibilityRole={issue ? "alert" : "text"} accessibilityLiveRegion="polite">
          {issue ? t(IssueMessage[issue]) : requirementText}
        </AppText>
      )}
      <DocumentActionSheet
        visible={sheet !== null}
        title={sheet?.kind === "side" && type ? t(documentSlot(type, sheet.side)) : t("registrationDoc.sheetTitle")}
        type={sheet?.kind === "add" ? { value: addType, onChange: setAddType } : undefined}
        actions={sheetActions()}
        onAction={(action) => runAction(sheet, action)}
        disabled={disabled}
        onClose={() => setSheet(null)}
      />
      {camera && type && draft.pending[camera.side] === camera.id && (
        <RegistrationDocumentCamera
          type={type}
          side={camera.side}
          frontCaptured={camera.side === "back" && Boolean(draft.photos.front)}
          onCancel={() => { continueToBack.current = false; controller.finish(camera); setCamera(null); settle(); }}
          onChoose={() => {
            continueToBack.current = false;
            setCamera(null);
            requestAnimationFrame(() => void choose(camera.side, camera));
          }}
          onConfirm={(photo) => {
            // Civil ID camera flow: the same open camera continues to the back (no modal hand-off).
            const next = confirmCameraPhoto(controller, camera, photo, continueToBack.current);
            continueToBack.current = false;
            setCamera(next);
            if (!next) settle();
          }}
        />
      )}
      {preview && draft.photos[preview] && (
        <Modal visible onRequestClose={() => setPreview(null)}
          supportedOrientations={["portrait", "portrait-upside-down", "landscape-left", "landscape-right"]}>
          <SafeAreaView style={[styles.preview, { backgroundColor: colors.bg }]} accessibilityViewIsModal>
            <Button variant="ghost" title={t("common.close")} onPress={() => setPreview(null)} />
            <Image source={draft.photos[preview]?.uri} contentFit="contain" cachePolicy="none" style={styles.preview}
              accessibilityLabel={t("registrationDoc.preview", { side: type ? t(documentSlot(type, preview)) : "" })} />
          </SafeAreaView>
        </Modal>
      )}
    </View>
  );
}

const IssueMessage = {
  unsupported: "registrationDoc.unsupported",
  unreadable: "registrationDoc.unreadable",
  tooLarge: "registrationDoc.tooLarge",
  busy: "registrationDoc.busy",
} as const;

const styles = StyleSheet.create({
  wrap: { gap: 6 },
  label: { paddingStart: 4, fontWeight: "500" },
  // v3 dashed add card: 40pt icon tile, title + hint, 14pt radius.
  addCard: { flexDirection: "row", alignItems: "center", gap: 14, minHeight: 68, paddingVertical: 14, paddingHorizontal: 16, borderWidth: 1.5, borderStyle: "dashed", borderRadius: 14 },
  iconTile: { width: 40, height: 40, borderRadius: 12, alignItems: "center", justifyContent: "center" },
  cardText: { flex: 1, minWidth: 0, gap: 2 },
  pressed: { transform: [{ scale: 0.98 }] },
  // v3 regDoc: 14pt radius, 1pt ring, row padding 12 8 12 16, gap 14; 1fr 1fr chips of 40pt.
  docCard: { borderWidth: 1, borderRadius: 14, paddingTop: 12, paddingBottom: 12, paddingStart: 16, paddingEnd: 8, gap: 12 },
  docRow: { flexDirection: "row", alignItems: "center", gap: 14 },
  removeButton: { width: 44, height: 44, borderRadius: 22, alignItems: "center", justifyContent: "center" },
  chips: { flexDirection: "row", flexWrap: "wrap", gap: 8, paddingEnd: 8 },
  chip: { flexGrow: 1, flexBasis: "40%", minHeight: 44, borderRadius: 12, borderWidth: 1, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6, paddingHorizontal: 10 },
  chipText: { fontSize: 14, fontWeight: "500", flexShrink: 1 },
  message: { paddingHorizontal: 4 },
  preview: { flex: 1 },
});
