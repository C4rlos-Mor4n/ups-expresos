-- Alertas del panel: filtra por suceso y ordena por fecha sobre millones de puntos.
CREATE INDEX "tracking_points_occurrenceCode_occurredAt_idx" ON "tracking_points"("occurrenceCode", "occurredAt");
-- Auditoría del panel: siempre se lista de la más reciente a la más antigua.
CREATE INDEX "audit_logs_createdAt_idx" ON "audit_logs"("createdAt");
