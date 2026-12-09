-- =====================================================
-- PESO POR UNIDAD EN LÍNEAS Y PREPARACIONES («Ud:»)
-- =====================================================
-- Hay artículos que RAM carga en unidades físicas (10 perfiles) y EVO convierte
-- a kilos (160); los kilos llegan detrás de «Ud:» en la descripción y el stock
-- de esos artículos va en kilos. La línea y su preparación pasan a guardarse en
-- kilos, y aquí queda el peso de cada unidad física para enseñar las unidades al
-- depósito y avisar a EVO en unidades. Nulo en el resto de artículos.

alter table public.order_lines
  add column if not exists evo_unit_weight numeric(14,6);

alter table public.preparation_items
  add column if not exists evo_unit_weight numeric(14,6);

-- La cantidad de la línea tenía 2 decimales y los kilos de EVO traen 3 («153.410»)
alter table public.order_lines
  alter column quantity type numeric(12,3) using quantity::numeric(12,3);

-- Liberar reserva admitía solo enteros: con kilos (153,41) o venta por kilo
-- (0,3) fallaba o redondeaba. Pasa a numeric; mismos permisos que tenía.
drop function if exists public.unreserve_stock(uuid, integer);

create or replace function public.unreserve_stock(p_inventory_id uuid, p_quantity numeric default 1)
returns void
language plpgsql
set search_path = public
as $$
begin
  update inventory
  set stock_reservado = greatest(0, stock_reservado - p_quantity)
  -- stock_total no cambia; stock_disponible se calcula solo
  where id = p_inventory_id;
end;
$$;

revoke all on function public.unreserve_stock(uuid, numeric) from public, anon;
grant execute on function public.unreserve_stock(uuid, numeric) to authenticated, service_role;
