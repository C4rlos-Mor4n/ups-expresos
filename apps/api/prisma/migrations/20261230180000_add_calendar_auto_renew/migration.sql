-- Renovación automática de la vigencia. Los calendarios existentes quedan con la renovación
-- activada: su fecha de fin se fijó al cargar los datos y nadie la extiende a mano.
ALTER TABLE "service_calendars" ADD COLUMN "autoRenew" BOOLEAN NOT NULL DEFAULT true;
