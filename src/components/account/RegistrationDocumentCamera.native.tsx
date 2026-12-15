import { CameraView, useCameraPermissions } from "expo-camera";
import { Image } from "expo-image";
import { useIsFocused } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { AppState, Linking, Modal, Platform, ScrollView, StyleSheet, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { AppText } from "@/components/foundation";
import { Button, useTheme } from "@/components/ui";
import { useI18n } from "@/i18n/I18nProvider";
import { chooseDocumentPictureSize, createDocumentCameraSession } from "@/lib/registrationCameraSession";
import { documentGuide, documentSlot, type DocumentPhoto, type DocumentSide, type DocumentType } from "@/lib/registrationDocuments";
import { DocumentImageError } from "@/lib/registrationImagePolicy";
import { discardDocumentSource, prepareDocumentPhoto } from "@/lib/registrationImage";

const orientations = ["portrait", "portrait-upside-down", "landscape-left", "landscape-right"] as const;

type Phase = "idle" | "requesting" | "denied" | "settings" | "live"
  | "capture" | "processing" | "preview" | "interrupted" | "failed" | "tooLarge";

type Props = {
  type: DocumentType;
  side: DocumentSide;
  onCancel: () => void;
  onChoose: () => void;
  onConfirm: (photo: DocumentPhoto) => void;
};

export function RegistrationDocumentCamera({ type, side, onCancel, onChoose, onConfirm }: Props) {
  const { t } = useI18n();
  const { colors } = useTheme();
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

  const start = async () => {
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
  };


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
    photoRef.current = null;
    onConfirm(current);
  };

  const live = active && focused && (phase === "live" || phase === "capture");
  const guide = documentGuide(layout.width, layout.height, type);
  const slot = t(documentSlot(type, side));
  const status = phase === "settings" ? t("registrationDoc.permissionSettings")
    : phase === "denied" ? t("registrationDoc.permissionDenied")
    : phase === "interrupted" ? t("registrationDoc.interrupted")
    : phase === "failed" ? t("registrationDoc.captureFailed")
    : phase === "tooLarge" ? t("registrationDoc.tooLarge")
    : phase === "processing" ? t("registrationDoc.preparing")
    : phase === "preview" ? t("registrationDoc.review")
    : t("registrationDoc.guide", { side: slot });

  return (
    <Modal visible onRequestClose={close} supportedOrientations={[...orientations]}>
      <SafeAreaView style={[styles.fill, { backgroundColor: colors.bg }]} accessibilityViewIsModal>
        <ScrollView contentContainerStyle={styles.content}>
          <View style={styles.heading}>
            <AppText accessibilityRole="header" variant="bodyStrong">{slot}</AppText>
            <Button variant="ghost" title={t("common.close")} onPress={close} />
          </View>
          <AppText tone="muted" accessibilityLiveRegion="polite">{status}</AppText>
          {(live || (phase === "preview" && photo)) && (
            <View style={styles.preview} onLayout={({ nativeEvent }) => setLayout(nativeEvent.layout)}>
              {live ? (
                <>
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
                  {guide.width > 0 && (
                    <View pointerEvents="none" style={[StyleSheet.absoluteFill, styles.mask]}>
                      <View style={styles.shade} />
                      <View style={[styles.band, { height: guide.height }]}>
                        <View style={styles.shade} />
                        <View style={{ width: guide.width }}>
                          <View style={[styles.corner, styles.topLeft]} />
                          <View style={[styles.corner, styles.topRight]} />
                          <View style={[styles.corner, styles.bottomLeft]} />
                          <View style={[styles.corner, styles.bottomRight]} />
                        </View>
                        <View style={styles.shade} />
                      </View>
                      <View style={styles.shade} />
                    </View>
                  )}
                </>
              ) : <Image source={photo?.uri} contentFit="contain" cachePolicy="none" style={StyleSheet.absoluteFill} />}
            </View>
          )}
          {phase === "preview" ? (
            <View style={styles.actions}>
              <Button title={t("registrationDoc.usePhoto")} onPress={confirm} />
              <Button variant="tonal" title={t("registrationDoc.retake")} onPress={retake} />
            </View>
          ) : live ? (
            <Button
              title={t("registrationDoc.capture")}
              onPress={() => void capture()}
              disabled={!ready}
              loading={phase === "capture"}
            />
          ) : (
            <View style={styles.actions}>
              {phase === "settings" && (
                <Button title={t("photo.openSettings")} onPress={() => void Linking.openSettings().catch(() => stop("failed"))} />
              )}
              <Button
                title={t(phase === "idle" ? "registrationDoc.openCamera" : "common.retry")}
                onPress={() => void start()}
                disabled={!active || phase === "processing"}
                loading={phase === "requesting" || phase === "processing"}
              />
              <Button variant="tonal" title={t("registrationDoc.choose")} onPress={choose} />
            </View>
          )}
        </ScrollView>
      </SafeAreaView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  content: { flexGrow: 1, paddingHorizontal: 20, paddingBottom: 16, gap: 10 },
  heading: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap" },
  preview: { flexGrow: 1, minHeight: 144, borderRadius: 16, overflow: "hidden", backgroundColor: "#0B0B0E" },
  mask: { direction: "ltr" },
  shade: { flex: 1, backgroundColor: "rgba(0,0,0,0.62)" },
  band: { flexDirection: "row" },
  corner: { position: "absolute", width: 16, height: 16, borderColor: "#FFF" },
  topLeft: { top: 0, start: 0, borderTopWidth: 2, borderStartWidth: 2, borderTopStartRadius: 5 },
  topRight: { top: 0, end: 0, borderTopWidth: 2, borderEndWidth: 2, borderTopEndRadius: 5 },
  bottomLeft: { bottom: 0, start: 0, borderBottomWidth: 2, borderStartWidth: 2, borderBottomStartRadius: 5 },
  bottomRight: { bottom: 0, end: 0, borderBottomWidth: 2, borderEndWidth: 2, borderBottomEndRadius: 5 },
  actions: { gap: 8 },
});
