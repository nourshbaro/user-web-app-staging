import { SymbolView, type SymbolViewProps } from "expo-symbols";
import { useRef } from "react";
import { Modal, Platform, Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { AppText, SegmentedControl } from "@/components/foundation";
import { useTheme } from "@/components/ui";
import { useReducedMotion } from "@/hooks/useReducedMotion";
import { useI18n } from "@/i18n/I18nProvider";
import type { DocumentType } from "@/lib/registrationDocuments";

export type DocumentAction = "camera" | "gallery" | "view" | "retake" | "replace" | "remove";
export type DocumentSheetAction = {
  key: DocumentAction;
  label: string;
  icon?: SymbolViewProps["name"];
  tone?: "brand" | "strong";
};

/**
 * v3 Register "Civil ID or passport" action sheet: a titled group of actions
 * and a separate Cancel, over a dimmed backdrop. Presentation only; the
 * actions belong to RegistrationDocuments. Cancel, the backdrop and Android
 * Back only close the sheet: nothing attached is changed or removed.
 * On iOS a camera or picker cannot present while this modal is still
 * dismissing, so the chosen action runs from `onDismiss` (the same rule as
 * ProfilePhotoSheet).
 */
export function DocumentActionSheet({
  visible,
  title,
  type,
  actions,
  disabled,
  onAction,
  onClose,
}: {
  visible: boolean;
  title: string;
  /** Shown only while adding a new document: picking the type never discards attached photos. */
  type?: { value: DocumentType; onChange: (type: DocumentType) => void };
  actions: readonly DocumentSheetAction[];
  disabled: boolean;
  /** Called once with the chosen action; the owner decides what it does. */
  onAction: (action: DocumentAction) => void;
  onClose: () => void;
}) {
  const theme = useTheme();
  const reducedMotion = useReducedMotion();
  const { t } = useI18n();
  const insets = useSafeAreaInsets();
  const pending = useRef<(() => void) | null>(null);

  const choose = (action: DocumentAction) => {
    if (disabled || pending.current) return;
    const run = () => onAction(action);
    if (Platform.OS === "ios") {
      pending.current = run;
      onClose();
    } else {
      onClose();
      run();
    }
  };

  return (
    <Modal
      visible={visible}
      transparent
      animationType={reducedMotion ? "fade" : "slide"}
      statusBarTranslucent
      onRequestClose={onClose}
      onDismiss={() => {
        const run = pending.current;
        pending.current = null;
        run?.();
      }}
    >
      <Pressable style={local.backdrop} onPress={onClose} accessibilityRole="button" accessibilityLabel={t("common.close")} />
      <View style={[local.sheet, { paddingBottom: insets.bottom + 12 }]} accessibilityViewIsModal>
        <View style={[local.group, { backgroundColor: theme.colors.surface }]}>
          <AppText accessibilityRole="header" variant="meta" tone="muted" align="center" style={local.title}>{title}</AppText>
          {type ? (
            <View style={[local.type, { borderTopColor: theme.colors.hairline }]}>
              <SegmentedControl
                role="radio"
                accessibilityLabel={t("registrationDoc.typeLabel")}
                options={[
                  { key: "civil_id", label: t("registrationDoc.civilId") },
                  { key: "passport", label: t("registrationDoc.passport") },
                ]}
                value={type.value}
                onChange={type.onChange}
              />
              <AppText variant="meta" tone="muted" align="center">
                {t(type.value === "civil_id" ? "registrationDoc.civilIdMeta" : "registrationDoc.passportMeta")}
              </AppText>
            </View>
          ) : null}
          {actions.map((action) => (
            <Pressable
              key={action.key}
              onPress={() => choose(action.key)}
              disabled={disabled}
              accessibilityRole="button"
              accessibilityLabel={action.label}
              aria-disabled={disabled}
              style={({ pressed }) => [
                local.option,
                { borderTopColor: theme.colors.hairline },
                pressed && { backgroundColor: theme.colors.surfaceSecondary },
              ]}
            >
              {action.icon ? (
                <View accessible={false} importantForAccessibility="no-hide-descendants">
                  <SymbolView
                    accessible={false}
                    name={action.icon}
                    size={22}
                    tintColor={action.tone === "strong" ? theme.colors.textStrong : theme.colors.brandInk}
                    fallback={<View />}
                  />
                </View>
              ) : null}
              <AppText
                variant="body"
                align="center"
                style={[local.optionText, { color: action.tone === "strong" ? theme.colors.textStrong : theme.colors.brandInk }]}
              >
                {action.label}
              </AppText>
            </Pressable>
          ))}
        </View>
        <Pressable
          onPress={onClose}
          accessibilityRole="button"
          accessibilityLabel={t("common.cancel")}
          style={({ pressed }) => [local.group, local.cancel, { backgroundColor: theme.colors.surface }, pressed && { opacity: 0.8 }]}
        >
          <AppText variant="bodyStrong" align="center" style={local.optionText}>{t("common.cancel")}</AppText>
        </Pressable>
      </View>
    </Modal>
  );
}

const local = {
  backdrop: { position: "absolute" as const, top: 0, bottom: 0, left: 0, right: 0, backgroundColor: "rgba(0,0,0,0.4)" },
  // v3: bottom action sheet, padding 0 10 34, gap 8, radius 16 groups (the profile-photo sheet's geometry).
  sheet: { position: "absolute" as const, left: 10, right: 10, bottom: 0, gap: 8 },
  group: { borderRadius: 16, overflow: "hidden" as const },
  title: { paddingVertical: 14, paddingHorizontal: 16, fontWeight: "400" as const },
  type: { borderTopWidth: 1, paddingHorizontal: 14, paddingVertical: 12, gap: 8 },
  // v3 rows: 56pt, icon + label centered, gap 10.
  option: { minHeight: 56, flexDirection: "row" as const, alignItems: "center" as const, justifyContent: "center" as const, gap: 10, borderTopWidth: 1, paddingHorizontal: 16 },
  optionText: { fontSize: 19 },
  cancel: { minHeight: 56, justifyContent: "center" as const },
};
