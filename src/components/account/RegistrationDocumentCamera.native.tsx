import { CameraView, useCameraPermissions } from "expo-camera";
import { Image } from "expo-image";
import { useIsFocused } from "expo-router";
import { SymbolView } from "expo-symbols";
import { useCallback, useEffect, useRef, useState } from "react";
import { ActivityIndicator, AppState, Linking, Modal, Platform, Pressable, StatusBar, StyleSheet, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { AppText } from "@/components/foundation";
import { useI18n } from "@/i18n/I18nProvider";
import { chooseDocumentPictureSize, createDocumentCameraSession } from "@/lib/registrationCameraSession";
import { DOCUMENT_SIDES, documentGuide, type DocumentPhoto, type DocumentSide, type DocumentType } from "@/lib/registrationDocuments";
import { DocumentImageError } from "@/lib/registrationImagePolicy";
import { discardDocumentSource, prepareDocumentPhoto } from "@/lib/registrationImage";

const orientations = ["portrait", "portrait-upside-down", "landscape-left", "landscape-right"] as const;

type Phase = "idle" | "requesting" | "denied" | "settings" | "live"
  | "capture" | "processing" | "preview" | "interrupted" | "failed" | "tooLarge";

type Props = {
  type: DocumentType;
  /** Changing the side keeps this camera open and starts the next capture (Civil ID front → back). */
  side: DocumentSide;
  /** Back step only: the front photo is already confirmed. */
  frontCaptured?: boolean;
  onCancel: () => void;
  onChoose: () => void;
  onConfirm: (photo: DocumentPhoto) => void;
};

export function RegistrationDocumentCamera({ type, side, frontCaptured = false, onCancel, onChoose, onConfirm }: Props) {
  const { t } = useI18n();
  const focused = useIsFocused();
  const [, requestPermission, getPermission] = useCameraPermissions();
  const [active, setActive] = useState(AppState.currentState === "active");
  const [phase, setPhase] = useState<Phase>("idle");
  const phaseRef = useRef<Phase>("idle");
  const [session] = useState(createDocumentCameraSession);
  const camera = useRef<CameraView>(null);
  const [attempt, setAttempt] = useState(0);
  const [ready, setReady] = useState(false);
  const [pictureSize, setPictureSize] = useState<string | undefined>(Platform.OS === "ios" ? "1920x1080" : undefined);
  const [layout, setLayout] = useState({ width: 0, height: 0 });
  const photoRef = useRef<DocumentPhoto | null>(null);
  const [photo, setPhoto] = useState<DocumentPhoto | null>(null);
  const startedFor = useRef<DocumentSide | null>(null);

  const transition = useCallback((next: Phase) => {
    phaseRef.current = next;
    setPhase(next);
  }, []);

  const stop = useCallback((next: Phase) => {
    session.next();
    setReady(false);
    transition(next);
  }, [session, transition]);

  useEffect(() => {
    const listener = AppState.addEventListener("change", (state) => {
      setActive(state === "active");
      // An inactive OS permission dialog is allowed to finish. A live or
      // processing camera session is invalidated as soon as the app leaves active.
      if (state !== "active" && ["live", "capture", "processing"].includes(phaseRef.current)) {
        stop("interrupted");
      }
    });
    return () => listener.remove();
  }, [stop]);

  useEffect(() => {
    if (!focused && phaseRef.current !== "idle") stop("interrupted");
  }, [focused, stop]);

  useEffect(() => () => {
    session.next();
    photoRef.current?.dispose();
    photoRef.current = null;
  }, [session]);

  const start = useCallback(async () => {
    if (!active || !focused || phaseRef.current === "requesting") return;
    const id = session.next();
    setReady(false);
    transition("requesting");
    try {
      let permission = await getPermission();
      if (!session.isCurrent(id)) return;
      if (!permission.granted && permission.canAskAgain) permission = await requestPermission();
      if (!session.isCurrent(id)) return;
      if (!permission.granted) {
        transition(permission.canAskAgain ? "denied" : "settings");
        return;
      }
      setAttempt(id);
      // The preview is rendered only after the OS permission dialog returns the app to active.
      transition("live");
    } catch {
      if (session.isCurrent(id)) stop("failed");
    }
  }, [active, focused, session, transition, getPermission, requestPermission, stop]);

  // "Take photo" was already chosen: open the camera (after the OS permission
  // prompt) without another button, once per side. The Civil ID back step
  // reuses this open camera instead of dismissing and presenting a new modal.
  useEffect(() => {
    if (!active || !focused || startedFor.current === side) return;
    startedFor.current = side;
    void start();
  }, [active, focused, side, start]);

  const close = () => {
    session.next();
    onCancel();
  };
  const choose = () => {
    session.next();
    onChoose();
  };

  const cameraReady = async (id: number) => {
    if (!session.isCurrent(id) || phaseRef.current !== "live") return;
    if (Platform.OS === "android" && !pictureSize) {
      try {
        const sizes = await camera.current?.getAvailablePictureSizesAsync();
        if (!session.isCurrent(id)) return;
        const size = sizes && chooseDocumentPictureSize(sizes);
        if (!size) {
          stop("failed");
          return;
        }
        // Applying the size rebinds the native camera. Its next ready event unlocks capture.
        setPictureSize(size);
      } catch {
        if (session.isCurrent(id)) stop("failed");
      }
      return;
    }
    session.ready();
    setReady(true);
  };

  const capture = async () => {
    const view = camera.current;
    if (!view || !focused || AppState.currentState !== "active") return;
    const id = session.beginCapture();
    if (id === null) return;
    transition("capture");
    try {
      const result = await view.takePictureAsync({ quality: 0.9, exif: false, base64: false, skipProcessing: false });
      if (!session.isCurrent(id)) {
        discardDocumentSource(result.uri, "camera");
        return;
      }
      transition("processing");
      const normalized = await prepareDocumentPhoto(result.uri, "camera");
      if (!session.isCurrent(id)) {
        normalized.dispose();
        return;
      }
      photoRef.current = normalized;
      setPhoto(normalized);
      transition("preview");
    } catch (error) {
      if (session.isCurrent(id)) stop(error instanceof DocumentImageError && error.reason === "tooLarge" ? "tooLarge" : "failed");
    }
  };

  const retake = () => {
    photoRef.current?.dispose();
    photoRef.current = null;
    setPhoto(null);
    void start();
  };

  const confirm = () => {
    const current = photoRef.current;
    if (!current) return;
    // Ownership moves to the document draft; this camera may continue to the next side.
    photoRef.current = null;
    setPhoto(null);
    onConfirm(current);
  };

  const live = active && focused && (phase === "live" || phase === "capture");
  const previewing = phase === "preview" && photo !== null;
  const guide = documentGuide(layout.width, layout.height, type);
  const twoSided = DOCUMENT_SIDES[type].length > 1;
  const title = t(type === "passport" ? "registrationDoc.cameraPassport" : side === "front" ? "registrationDoc.cameraFront" : "registrationDoc.cameraBack");
  const frame = t(type === "passport" ? "registrationDoc.framePassport" : side === "front" ? "registrationDoc.frameFront" : "registrationDoc.frameBack");
  const problem = phase === "settings" ? t("registrationDoc.permissionSettings")
    : phase === "denied" ? t("registrationDoc.permissionDenied")
    : phase === "interrupted" ? t("registrationDoc.interrupted")
    : phase === "failed" ? t("registrationDoc.captureFailed")
    : phase === "tooLarge" ? t("registrationDoc.tooLarge")
    : null;
  const message = problem ?? (phase === "processing" ? t("registrationDoc.preparing")
    : previewing ? t("registrationDoc.review")
    : t(type === "passport" ? "registrationDoc.hintPassport" : side === "front" ? "registrationDoc.hintFront" : "registrationDoc.hintBack"));
  const starting = phase === "idle" || phase === "requesting" || phase === "processing" || (live && !ready && phase === "live");

  return (
    <Modal visible onRequestClose={close} supportedOrientations={[...orientations]} statusBarTranslucent>
      <StatusBar barStyle="light-content" />
      <View style={styles.root} accessibilityViewIsModal>
        {live && (
          <CameraView
            ref={camera}
            key={attempt}
            facing="back"
            mode="picture"
            pictureSize={pictureSize}
            style={StyleSheet.absoluteFill}
            onCameraReady={() => void cameraReady(attempt)}
            onMountError={() => { if (session.isCurrent(attempt)) stop("failed"); }}
          />
        )}
        <SafeAreaView style={styles.fill} edges={["top", "bottom", "left", "right"]}>
          {/* v3 camera header: 44pt round close, centered title and step. */}
          <View style={[styles.header, styles.shade]}>
            <Pressable onPress={close} accessibilityRole="button" accessibilityLabel={t("registrationDoc.closeCamera")}
              hitSlop={4} style={({ pressed }) => [styles.round, pressed && styles.pressed]}>
              <SymbolView accessible={false} name={{ ios: "xmark", android: "close", web: "close" }} size={20} tintColor="#FFFFFF"
                fallback={<AppText style={styles.light}>✕</AppText>} />
            </Pressable>
            <View style={styles.titles}>
              <AppText accessibilityRole="header" numberOfLines={1} style={[styles.light, styles.title]}>{title}</AppText>
              {twoSided && (
                <AppText style={styles.step}>
                  {t("registrationDoc.step", { current: side === "front" ? "1" : "2", total: "2" })}
                </AppText>
              )}
            </View>
            <View style={styles.round} />
          </View>

          {/* Guide frame over a 66% scrim; the frame size stays the production guide. */}
          <View style={styles.middle} onLayout={({ nativeEvent }) => setLayout(nativeEvent.layout)}>
            {previewing ? (
              <View style={[styles.fill, styles.shade, styles.previewWrap]}>
                <Image source={photo?.uri} contentFit="contain" cachePolicy="none" style={styles.fill}
                  accessibilityLabel={frame} />
              </View>
            ) : guide.width > 0 ? (
              <View style={[styles.fill, styles.mask]}>
                <View style={[styles.grow, styles.shade]} />
                <View style={[styles.band, { height: guide.height }]}>
                  <View style={[styles.grow, styles.shade]} />
                  <View accessible accessibilityRole="image" accessibilityLabel={frame} style={[styles.frame, { width: guide.width }]}>
                    <View style={[styles.corner, styles.topLeft]} />
                    <View style={[styles.corner, styles.topRight]} />
                    <View style={[styles.corner, styles.bottomLeft]} />
                    <View style={[styles.corner, styles.bottomRight]} />
                    {starting && <ActivityIndicator color="#FFFFFF" style={styles.fill} accessibilityElementsHidden importantForAccessibility="no" />}
                  </View>
                  <View style={[styles.grow, styles.shade]} />
                </View>
                <View style={[styles.grow, styles.shade]} />
              </View>
            ) : <View style={[styles.fill, styles.shade]} />}
          </View>

          {/* v3 bottom: captured indicator, hint, then gallery / shutter (or Retake / Use photo). */}
          <View style={[styles.bottom, styles.shade]}>
            {frontCaptured && side === "back" && !previewing && (
              <View style={styles.pill}>
                <SymbolView accessible={false} name={{ ios: "checkmark", android: "check", web: "check" }} size={16} tintColor="#7CE0A0" fallback={<View />} />
                <AppText style={styles.pillText}>{t("registrationDoc.frontCaptured")}</AppText>
              </View>
            )}
            <AppText style={[styles.light, styles.hint]} accessibilityRole={problem ? "alert" : "text"} accessibilityLiveRegion="polite">
              {message}
            </AppText>
            {previewing ? (
              <View style={styles.choiceRow}>
                <Pressable onPress={retake} accessibilityRole="button" accessibilityLabel={t("registrationDoc.retake")}
                  style={({ pressed }) => [styles.choice, styles.secondary, pressed && styles.pressed]}>
                  <AppText style={[styles.light, styles.choiceText]}>{t("registrationDoc.retake")}</AppText>
                </Pressable>
                <Pressable onPress={confirm} accessibilityRole="button" accessibilityLabel={t("registrationDoc.usePhoto")}
                  style={({ pressed }) => [styles.choice, styles.primary, pressed && styles.pressed]}>
                  <AppText style={[styles.dark, styles.choiceText]}>{t("registrationDoc.usePhoto")}</AppText>
                </Pressable>
              </View>
            ) : (
              <>
                {(phase === "settings" || phase === "denied" || phase === "interrupted" || phase === "failed" || phase === "tooLarge") && (
                  <Pressable
                    onPress={phase === "settings" ? () => void Linking.openSettings().catch(() => stop("failed")) : () => void start()}
                    disabled={!active}
                    aria-disabled={!active}
                    accessibilityRole="button"
                    style={({ pressed }) => [styles.choice, styles.primary, styles.recover, pressed && styles.pressed]}
                  >
                    <AppText style={[styles.dark, styles.choiceText]}>{t(phase === "settings" ? "photo.openSettings" : "common.retry")}</AppText>
                  </Pressable>
                )}
                <View style={styles.controls}>
                  <View style={styles.side}>
                    <Pressable onPress={choose} accessibilityRole="button" accessibilityLabel={t("registrationDoc.gallery")}
                      style={({ pressed }) => [styles.gallery, pressed && styles.pressed]}>
                      <SymbolView accessible={false} name={{ ios: "photo", android: "image", web: "image" }} size={22} tintColor="#FFFFFF" fallback={<View />} />
                    </Pressable>
                  </View>
                  <Pressable
                    onPress={() => void capture()}
                    disabled={!live || !ready || phase === "capture"}
                    aria-disabled={!live || !ready || phase === "capture"}
                    aria-busy={phase === "capture"}
                    accessibilityRole="button"
                    accessibilityLabel={t("registrationDoc.capture")}
                    style={({ pressed }) => [styles.shutter, (!live || !ready) && styles.disabled, pressed && styles.shutterPressed]}
                  >
                    <View style={styles.shutterDisk}>
                      {phase === "capture" && <ActivityIndicator color="#111111" accessibilityElementsHidden importantForAccessibility="no" />}
                    </View>
                  </Pressable>
                  <View style={styles.side} />
                </View>
              </>
            )}
          </View>
        </SafeAreaView>
      </View>
    </Modal>
  );
}

const SCRIM = "rgba(0,0,0,0.66)";

const styles = StyleSheet.create({
  // Camera UI stays dark in both themes (v3 regCam).
  root: { flex: 1, backgroundColor: "#141210" },
  fill: { flex: 1 },
  grow: { flexGrow: 1 },
  shade: { backgroundColor: SCRIM },
  light: { color: "#FFFFFF" },
  dark: { color: "#111111" },
  pressed: { opacity: 0.8, transform: [{ scale: 0.96 }] },
  disabled: { opacity: 0.5 },
  header: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: 12, paddingTop: 10, paddingBottom: 12 },
  round: { width: 44, height: 44, borderRadius: 22, alignItems: "center", justifyContent: "center", backgroundColor: "rgba(0,0,0,0.45)" },
  titles: { flex: 1, alignItems: "center", gap: 2, paddingHorizontal: 8 },
  title: { fontSize: 17, fontWeight: "600" },
  step: { fontSize: 13, fontWeight: "500", color: "rgba(255,255,255,0.85)" },
  middle: { flex: 1, minHeight: 120 },
  // Physical layout: the cut-out is symmetric and the camera image never mirrors.
  mask: { direction: "ltr" },
  band: { flexDirection: "row" },
  frame: { borderRadius: 14, borderWidth: 2, borderColor: "rgba(255,255,255,0.9)" },
  corner: { position: "absolute", width: 28, height: 28, borderColor: "#FFFFFF" },
  topLeft: { top: -6, left: -6, borderTopWidth: 4, borderLeftWidth: 4, borderTopLeftRadius: 16 },
  topRight: { top: -6, right: -6, borderTopWidth: 4, borderRightWidth: 4, borderTopRightRadius: 16 },
  bottomLeft: { bottom: -6, left: -6, borderBottomWidth: 4, borderLeftWidth: 4, borderBottomLeftRadius: 16 },
  bottomRight: { bottom: -6, right: -6, borderBottomWidth: 4, borderRightWidth: 4, borderBottomRightRadius: 16 },
  previewWrap: { padding: 16 },
  bottom: { alignItems: "center", gap: 22, paddingHorizontal: 24, paddingTop: 16, paddingBottom: 24 },
  pill: { flexDirection: "row", alignItems: "center", gap: 6, height: 30, paddingStart: 8, paddingEnd: 12, borderRadius: 15, backgroundColor: "rgba(255,255,255,0.18)" },
  pillText: { color: "#FFFFFF", fontSize: 13, fontWeight: "600" },
  hint: { maxWidth: 300, textAlign: "center", fontSize: 15, lineHeight: 21 },
  controls: { width: "100%", flexDirection: "row", alignItems: "center" },
  side: { flex: 1, alignItems: "flex-start" },
  gallery: { width: 48, height: 48, borderRadius: 12, borderWidth: 1.5, borderColor: "rgba(255,255,255,0.7)", backgroundColor: "rgba(255,255,255,0.12)", alignItems: "center", justifyContent: "center" },
  shutter: { width: 76, height: 76, borderRadius: 38, borderWidth: 4, borderColor: "#FFFFFF", padding: 4 },
  shutterPressed: { transform: [{ scale: 0.92 }] },
  shutterDisk: { flex: 1, borderRadius: 34, backgroundColor: "#FFFFFF", alignItems: "center", justifyContent: "center" },
  choiceRow: { width: "100%", flexDirection: "row", gap: 12 },
  choice: { flex: 1, minHeight: 50, borderRadius: 14, alignItems: "center", justifyContent: "center", paddingHorizontal: 16 },
  primary: { backgroundColor: "#FFFFFF" },
  secondary: { borderWidth: 1.5, borderColor: "rgba(255,255,255,0.7)", backgroundColor: "rgba(255,255,255,0.12)" },
  recover: { flex: 0, alignSelf: "stretch" },
  choiceText: { fontSize: 16, fontWeight: "600" },
});
