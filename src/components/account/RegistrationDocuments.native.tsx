import { Image } from "expo-image";
import * as ImagePicker from "expo-image-picker";
import { useRef, useState, useSyncExternalStore } from "react";
import { Keyboard, Modal, Pressable, StyleSheet, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { SymbolView } from "expo-symbols";
import { AppText } from "@/components/foundation";
import { Button, useTheme } from "@/components/ui";
import { useI18n } from "@/i18n/I18nProvider";
import {
  DOCUMENT_SIDES,
  documentRequirement,
  documentSlot,
  type DocumentSide,
  type DocumentType,
  type RegistrationDocumentsController,
} from "@/lib/registrationDocuments";
import { DocumentImageError } from "@/lib/registrationImagePolicy";
import { discardDocumentSource, prepareDocumentPhoto } from "@/lib/registrationImage";
import { RegistrationDocumentCamera } from "./RegistrationDocumentCamera";

type Props = { controller: RegistrationDocumentsController; disabled: boolean };
type CameraTicket = NonNullable<ReturnType<RegistrationDocumentsController["begin"]>>;

export default function RegistrationDocuments({ controller, disabled }: Props) {
  const { t } = useI18n();
  const { colors } = useTheme();
  const draft = useSyncExternalStore(controller.subscribe, controller.snapshot);
  const [camera, setCamera] = useState<CameraTicket | null>(null);
  const [preview, setPreview] = useState<DocumentSide | null>(null);
  const [issue, setIssue] = useState<DocumentImageError["reason"] | null>(null);
  const pickerOpen = useRef(false);
  const requirement = documentRequirement(draft);

  const choose = async (side: DocumentSide, reserved?: CameraTicket) => {
    if (pickerOpen.current || disabled || (reserved && !controller.isCurrent(reserved))) {
      if (reserved) controller.finish(reserved);
      return;
    }
    const ticket = reserved ?? controller.begin(side);
    if (!ticket) return;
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
    }
  };

  const openCamera = (side: DocumentSide) => {
    Keyboard.dismiss();
    setIssue(null);
    const ticket = controller.begin(side);
    if (ticket) setCamera(ticket);
  };

  const select = (type: DocumentType) => {
    if (draft.type === type) return;
    setIssue(null);
    setPreview(null);
    controller.select(type);
  };

  const requirementText = requirement === "pending" ? t("registrationDoc.preparing")
    : requirement && draft.type ? t("registrationDoc.missing", { side: t(documentSlot(draft.type, requirement)) })
    : null;

  return (
    <View style={styles.wrap}>
      <AppText accessibilityRole="header" variant="meta" tone="muted" style={styles.label}>{t("registrationDoc.title")}</AppText>
      {!draft.expanded ? (
        // v3 Register: a dashed "Add Civil ID or passport" card opens the existing capture / picker controls.
        <Pressable
          style={({ pressed }) => [
            styles.addCard,
            { borderColor: colors.border, backgroundColor: colors.surface, opacity: disabled ? 0.55 : 1 },
            pressed && !disabled && styles.pressed,
          ]}
          accessibilityRole="button"
          accessibilityHint={t("registrationDoc.addHint")}
          aria-expanded={false}
          disabled={disabled}
          aria-disabled={disabled}
          onPress={controller.open}
        >
          <View style={[styles.addIcon, { backgroundColor: colors.tones.neutral.bg }]} accessible={false} importantForAccessibility="no-hide-descendants">
            <SymbolView
              accessible={false}
              name={{ ios: "camera", android: "photo_camera", web: "photo_camera" }}
              size={22}
              tintColor={colors.actionPrimary}
              fallback={<View />}
            />
          </View>
          <View style={styles.addText}>
            <AppText variant="bodyStrong">{t("registrationDoc.add")}</AppText>
            <AppText variant="meta" tone="muted">{t("registrationDoc.addHint")}</AppText>
          </View>
        </Pressable>
      ) : (
        <View style={[styles.section, { borderColor: colors.border, backgroundColor: colors.surface }]}>
          <AppText tone="muted">{t("registrationDoc.help")}</AppText>
          <View style={styles.types} accessibilityRole="radiogroup">
            {(["civil_id", "passport"] as const).map((type) => (
              <Pressable
                key={type}
                accessibilityRole="radio"
                accessibilityState={{ checked: draft.type === type, disabled }}
                disabled={disabled}
                onPress={() => select(type)}
                style={[
                  styles.choice,
                  { borderColor: draft.type === type ? colors.tones.brand.fg : colors.border,
                    backgroundColor: draft.type === type ? colors.tones.brand.bg : colors.surface },
                ]}
              >
                <AppText tone={draft.type === type ? "brand" : "strong"}>
                  {t(type === "civil_id" ? "registrationDoc.civilId" : "registrationDoc.passport")}
                </AppText>
              </Pressable>
            ))}
          </View>

          {draft.type && DOCUMENT_SIDES[draft.type].map((side) => {
            const photo = draft.photos[side];
            const busy = Boolean(draft.pending[side]);
            const label = t(documentSlot(draft.type!, side));
            const captureLabel = t(photo ? "registrationDoc.retake" : "registrationDoc.capture");
            const chooseLabel = t(photo ? "registrationDoc.replace" : "registrationDoc.choose");
            return (
              <View key={side} style={[styles.slot, { borderColor: colors.border }]}>
                <AppText variant="bodyStrong">{label}</AppText>
                {photo && (
                  <>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={t("registrationDoc.preview", { side: label })}
                      onPress={() => setPreview(side)}
                      disabled={disabled}
                    >
                      <Image source={photo.uri} contentFit="contain" cachePolicy="none" style={styles.thumbnail} />
                    </Pressable>
                    <AppText tone="muted">{t("registrationDoc.attached")}</AppText>
                  </>
                )}
                <View style={styles.types}>
                  <Button variant="tonal" title={captureLabel} accessibilityLabel={t("registrationDoc.slotAction", { action: captureLabel, side: label })}
                    disabled={disabled || busy} onPress={() => openCamera(side)} />
                  <Button variant="tonal" title={chooseLabel} accessibilityLabel={t("registrationDoc.slotAction", { action: chooseLabel, side: label })}
                    disabled={disabled || busy} onPress={() => void choose(side)} />
                  {(photo || busy) && (
                    <Button variant="ghost" title={t("registrationDoc.remove")} disabled={disabled}
                      accessibilityLabel={t("registrationDoc.slotAction", { action: t("registrationDoc.remove"), side: label })}
                      onPress={() => { setIssue(null); controller.remove(side); }} />
                  )}
                </View>
              </View>
            );
          })}
          {(issue || requirementText) && (
            <AppText tone={issue ? "danger" : "muted"} accessibilityRole={issue ? "alert" : "text"} accessibilityLiveRegion="polite">
              {issue ? t(IssueMessage[issue]) : requirementText}
            </AppText>
          )}
          <Button variant="ghost" title={t("registrationDoc.skip")} disabled={disabled}
            onPress={() => { setIssue(null); controller.clear(); }} />
        </View>
      )}
      {camera && draft.type && draft.pending[camera.side] === camera.id && (
        <RegistrationDocumentCamera
          type={draft.type}
          side={camera.side}
          onCancel={() => { controller.finish(camera); setCamera(null); }}
          onChoose={() => {
            setCamera(null);
            requestAnimationFrame(() => void choose(camera.side, camera));
          }}
          onConfirm={(photo) => { controller.finish(camera, photo); setCamera(null); }}
        />
      )}
      {preview && draft.photos[preview] && (
        <Modal visible onRequestClose={() => setPreview(null)}
          supportedOrientations={["portrait", "portrait-upside-down", "landscape-left", "landscape-right"]}>
          <SafeAreaView style={[styles.preview, { backgroundColor: colors.bg }]} accessibilityViewIsModal>
            <Button variant="ghost" title={t("common.close")} onPress={() => setPreview(null)} />
            <Image source={draft.photos[preview]?.uri} contentFit="contain" cachePolicy="none" style={styles.preview} />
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
  section: { borderWidth: 1, borderRadius: 16, padding: 12, gap: 8 },
  // v3 dashed add card: 40pt icon tile, title + hint, 14pt radius.
  addCard: { flexDirection: "row", alignItems: "center", gap: 14, minHeight: 68, paddingVertical: 14, paddingHorizontal: 16, borderWidth: 1.5, borderStyle: "dashed", borderRadius: 14 },
  addIcon: { width: 40, height: 40, borderRadius: 12, alignItems: "center", justifyContent: "center" },
  addText: { flex: 1, minWidth: 0, gap: 2 },
  pressed: { transform: [{ scale: 0.98 }] },
  types: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  choice: { borderWidth: 1, borderRadius: 12, minHeight: 44, justifyContent: "center", paddingHorizontal: 12 },
  slot: { borderWidth: 1, borderRadius: 12, padding: 10, gap: 8 },
  thumbnail: { height: 100, borderRadius: 8 },
  preview: { flex: 1 },
});
