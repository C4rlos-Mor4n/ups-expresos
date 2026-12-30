import { useCallback, useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { useLocalSearchParams, useRouter } from "expo-router";
import { Ionicons } from "@expo/vector-icons";
import {
  AppScreen,
  InlineState,
  PrimaryButton,
  ScreenHeader,
  SectionTitle,
  StatusBadge,
  uiStyles,
} from "@/components/operational-ui";
import { DriverGpsCard } from "@/components/driver-gps-card";
import { Colors } from "@/constants/Colors";
import { operationalService } from "@/services/operational.service";
import type { DriverAssignment } from "@/types/operational";
import { getOperationalErrorMessage } from "@/utils/error-message";
import {
  formatGuayaquilDateTime,
  formatOperationalTime,
  getDirectionLabel,
  getRouteEndpoints,
} from "@/utils/operational";

export default function CurrentRunScreen() {
  const { runId } = useLocalSearchParams<{ runId: string }>();
  const router = useRouter();
  const [assignment, setAssignment] = useState<DriverAssignment | null>(null);
  const [loading, setLoading] = useState(true);
  const [finishing, setFinishing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Error de la acción de finalizar: se muestra junto al botón sin ocultar el recorrido.
  const [actionError, setActionError] = useState<string | null>(null);
  // Candado síncrono contra doble pulsación / doble confirmación del diálogo.
  const finishingRef = useRef(false);
  const load = useCallback(async () => {
    try {
      setLoading(true);
      setError(null);
      const current = await operationalService.getCurrentDriverRun();
      if (!current || current.run?.id !== runId) {
        setAssignment(null);
        return;
      }
      setAssignment(current);
    } catch (requestError) {
      setError(getOperationalErrorMessage(requestError));
    } finally {
      setLoading(false);
    }
  }, [runId]);
  useEffect(() => {
    const initialLoad = setTimeout(() => {
      void load();
    }, 0);
    return () => clearTimeout(initialLoad);
  }, [load]);
  const finish = () =>
    Alert.alert(
      "Finalizar recorrido",
      "Confirma que este servicio ha terminado.",
      [
        { text: "Cancelar", style: "cancel" },
        {
          text: "Finalizar",
          style: "destructive",
          onPress: () => {
            void finishConfirmed();
          },
        },
      ],
    );
  const finishConfirmed = async () => {
    if (!assignment?.run || finishingRef.current) return;
    finishingRef.current = true;
    const runIdToFinish = assignment.run.id;
    try {
      setFinishing(true);
      setActionError(null);
      const updated = await operationalService.finishDriverRun(runIdToFinish);
      setAssignment(updated);
    } catch (requestError) {
      setActionError(getOperationalErrorMessage(requestError));
      // Resincroniza: si la solicitud llegó pero se perdió la respuesta (o ya
      // estaba finalizado), el estado real manda sobre el que se veía.
      try {
        const current = await operationalService.getCurrentDriverRun();
        if (!current || current.run?.id !== runIdToFinish) {
          setAssignment(null);
        } else {
          setAssignment(current);
        }
      } catch {
        // Sin red: se conserva el último estado conocido y el mensaje de error.
      }
    } finally {
      finishingRef.current = false;
      setFinishing(false);
    }
  };
  if (loading)
    return (
      <AppScreen>
        <ScreenHeader
          title="Recorrido actual"
          back
          onBack={() => router.back()}
        />
        <View style={styles.loading}>
          <ActivityIndicator color={Colors.primary} size="large" />
        </View>
      </AppScreen>
    );
  if (error)
    return (
      <AppScreen>
        <ScreenHeader
          title="Recorrido actual"
          back
          onBack={() => router.back()}
        />
        <InlineState
          icon="cloud-offline-outline"
          title="No pudimos cargar el recorrido"
          message={error}
          action={
            <Pressable onPress={() => void load()}>
              <Text style={styles.retry}>Reintentar</Text>
            </Pressable>
          }
        />
      </AppScreen>
    );
  if (!assignment || !assignment.run)
    return (
      <AppScreen>
        <ScreenHeader
          title="Recorrido actual"
          back
          onBack={() => router.back()}
        />
        <InlineState
          icon="checkmark-done-outline"
          title="No hay recorrido en curso"
          message="Este recorrido ya finalizó o no está disponible para tu sesión."
          action={
            <PrimaryButton
              label="Ver mis servicios"
              tone="outline"
              onPress={() => router.replace("/(driver)/(tabs)/assignments")}
            />
          }
        />
      </AppScreen>
    );
  const isInProgress = assignment.run.status === "IN_PROGRESS";
  return (
    <AppScreen>
      <ScreenHeader
        title="Recorrido actual"
        subtitle={assignment.departure.serviceLine.name}
        back
        onBack={() => router.back()}
      />
      <ScrollView contentContainerStyle={uiStyles.scrollContent}>
        <View style={styles.active}>
          <View style={styles.activeTop}>
            <View style={styles.live}>
              <View style={styles.liveDot} />
              <Text style={styles.liveText}>
                {isInProgress ? "EN RECORRIDO" : "FINALIZADO"}
              </Text>
            </View>
            <StatusBadge state={assignment.operationalStatus} />
          </View>
          <Text style={styles.time}>
            {formatOperationalTime(assignment.departure.scheduledTime)}
          </Text>
          <Text style={styles.activeCopy}>
            {getDirectionLabel(assignment.departure.direction)} ·{" "}
            {getRouteEndpoints(assignment.journey.routePath.stops) ??
              assignment.departure.serviceLine.name}
          </Text>
        </View>
        <View style={styles.info}>
          <InfoRow
            icon="bus-outline"
            label="Vehículo"
            value={`${assignment.vehicle.code} · ${assignment.vehicle.plate}`}
          />
          <InfoRow
            icon="play-circle-outline"
            label={
              assignment.run.startSource === "SYSTEM"
                ? "Inicio real (automático)"
                : "Inicio real"
            }
            value={formatGuayaquilDateTime(assignment.run.startedAt)}
          />
          {assignment.run.completedAt ? (
            <InfoRow
              icon="checkmark-circle-outline"
              label="Finalización real"
              value={formatGuayaquilDateTime(assignment.run.completedAt)}
            />
          ) : null}
        </View>
        {isInProgress ? (
          <DriverGpsCard
            assignmentId={assignment.id}
            stops={assignment.journey.routePath.stops}
          />
        ) : null}
        <SectionTitle>Paradas del recorrido</SectionTitle>
        <View style={styles.route}>
          {assignment.journey.routePath.stops.map((stop) => (
            <View key={stop.stop.id} style={styles.stop}>
              <View style={styles.marker}>
                <Text style={styles.markerText}>{stop.stopOrder}</Text>
              </View>
              <View style={styles.stopCopy}>
                <Text style={styles.stopName}>{stop.stop.name}</Text>
                {stop.stop.reference ? (
                  <Text style={styles.stopReference}>
                    {stop.stop.reference}
                  </Text>
                ) : null}
              </View>
            </View>
          ))}
        </View>
        {actionError ? <Text style={styles.inlineError}>{actionError}</Text> : null}
        {isInProgress ? (
          <PrimaryButton
            label="Finalizar recorrido"
            icon="stop-circle-outline"
            tone="gold"
            loading={finishing}
            onPress={finish}
          />
        ) : (
          <PrimaryButton
            label="Volver a mis servicios"
            tone="outline"
            onPress={() => router.replace("/(driver)/(tabs)/assignments")}
          />
        )}
      </ScrollView>
    </AppScreen>
  );
}
function InfoRow({
  icon,
  label,
  value,
}: {
  icon: keyof typeof Ionicons.glyphMap;
  label: string;
  value: string;
}) {
  return (
    <View style={styles.infoRow}>
      <Ionicons name={icon} size={20} color={Colors.primary} />
      <View style={styles.infoCopy}>
        <Text style={styles.infoLabel}>{label}</Text>
        <Text style={styles.infoValue}>{value}</Text>
      </View>
    </View>
  );
}
const styles = StyleSheet.create({
  loading: { flex: 1, alignItems: "center", justifyContent: "center" },
  retry: {
    color: Colors.primary,
    fontFamily: "Inter-SemiBold",
    fontSize: 15,
    marginTop: 12,
  },
  active: {
    backgroundColor: Colors.navy,
    borderRadius: 18,
    padding: 20,
    gap: 8,
  },
  activeTop: {
    flexDirection: "row",
    justifyContent: "space-between",
    gap: 10,
    alignItems: "center",
  },
  live: { flexDirection: "row", alignItems: "center", gap: 6 },
  liveDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: Colors.secondary,
  },
  liveText: {
    color: "#D6E4F3",
    fontFamily: "Inter-SemiBold",
    fontSize: 11,
    letterSpacing: 0.6,
  },
  time: { color: Colors.white, fontFamily: "Inter-Bold", fontSize: 34 },
  activeCopy: { color: "#D6E4F3", fontFamily: "Inter-Regular", fontSize: 14 },
  info: {
    backgroundColor: Colors.white,
    borderRadius: 16,
    padding: 16,
    gap: 16,
    shadowColor: Colors.navy,
    shadowOpacity: 0.05,
    shadowRadius: 12,
    shadowOffset: { width: 0, height: 5 },
    elevation: 1,
  },
  infoRow: { flexDirection: "row", gap: 12, alignItems: "flex-start" },
  infoCopy: { flex: 1, gap: 3 },
  infoLabel: {
    color: Colors.text.light,
    fontFamily: "Inter-Regular",
    fontSize: 12,
  },
  infoValue: {
    color: Colors.text.dark,
    fontFamily: "Inter-SemiBold",
    fontSize: 14,
    lineHeight: 20,
  },
  route: {
    backgroundColor: Colors.white,
    borderRadius: 16,
    padding: 16,
    gap: 12,
    shadowColor: Colors.navy,
    shadowOpacity: 0.05,
    shadowRadius: 12,
    shadowOffset: { width: 0, height: 5 },
    elevation: 1,
  },
  stop: { flexDirection: "row", gap: 10, alignItems: "flex-start" },
  marker: {
    width: 25,
    height: 25,
    borderRadius: 13,
    backgroundColor: Colors.background.alt,
    justifyContent: "center",
    alignItems: "center",
  },
  markerText: { color: Colors.primary, fontFamily: "Inter-Bold", fontSize: 11 },
  stopCopy: { flex: 1 },
  stopName: {
    color: Colors.text.dark,
    fontFamily: "Inter-Regular",
    fontSize: 14,
  },
  stopReference: {
    color: Colors.text.light,
    fontFamily: "Inter-Regular",
    fontSize: 12,
    marginTop: 2,
  },
  inlineError: {
    color: Colors.error,
    fontFamily: "Inter-Regular",
    fontSize: 13,
    textAlign: "center",
  },
});
