-- =====================================================
-- CANTIDADES CON DECIMALES EN LÍNEAS Y PREPARACIÓN
-- =====================================================
-- Lo que se vende por kilo (tornillos, p. ej.) llega de EVO con decimales
-- (0,3). Estas columnas eran enteras y la app redondeaba hacia arriba: un
-- pedido de 0,3 se preparaba como 1. Pasan a numeric(12,3); los enteros que
-- ya hay no cambian. Las chapas y piezas de corte siguen en enteros (cut_orders).

alter table public.order_lines
  alter column units type numeric(12,3) using units::numeric(12,3),
  alter column quantity_pending_approval type numeric(12,3) using quantity_pending_approval::numeric(12,3);

alter table public.preparation_items
  alter column quantity_requested type numeric(12,3) using quantity_requested::numeric(12,3),
  alter column quantity_prepared type numeric(12,3) using quantity_prepared::numeric(12,3),
  alter column quantity_delivered type numeric(12,3) using quantity_delivered::numeric(12,3);
