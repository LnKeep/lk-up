---
title: Informes
video:
---
Conteos y totales para un período y un sitio, a partir de los datos de este dispositivo. Lo usan
los gerentes y administradores; cada bloque indica en qué se basan sus números.

## Qué puede hacer

- Elija el **Período** —**Esta semana**, **Este mes**, **Este trimestre** o **Rango
  personalizado**— y un sitio.
- Vea órdenes de trabajo (con una línea **Arreglo rápido** tras **Total**: los arreglos rápidos,
  ya contados arriba, como cifras propias), solicitudes, **Preventivo a tiempo**, paradas por motivo o por activo, y
  **Confiabilidad** (fallas, MTBF, MTTR, disponibilidad) con los **Códigos de problema más
  frecuentes** y las **Repeticiones** (reparaciones que volvieron con el mismo código de problema en
  la misma máquina dentro de 90 días). Una parada sin motivo (**Sin especificar**) no se cuenta como falla; una línea bajo
  las cifras dice cuántas hay y por cuánto tiempo.
- **Preventivo que no encontró nada** (bajo **Preventivo a tiempo**) lista los programas cuyo
  trabajo preventivo se terminó al menos 3 veces en el período sin encontrar nada —ningún punto
  fallido de la lista de verificación, ninguna orden de trabajo creada a partir de la ejecución,
  ninguna pieza usada o reservada— con la sugerencia de alargar el intervalo o convertir el programa
  en una ronda. También lista las máquinas que tuvieron al menos dos averías en el período aunque su
  preventivo se terminó a tiempo. Un programa con menos de 3 ejecuciones no se juzga (una nota dice
  cuántos), así que elija un período más largo para un programa mensual. Las averías son las paradas
  registradas con el motivo **Avería**, como en Confiabilidad. Tiene PDF y Excel como los demás
  bloques y no se ofrece en los tableros.
- Revise **Repuestos consumidos**, **Existencias inmovilizadas** (repuestos sin movimiento en 90,
  180 o 365 días), horas y costos de mano de obra por activo, y la **Carga de los técnicos** para
  esta semana y las tres siguientes.
- **¿Sirvió?** muestra con qué frecuencia quienes reportaron dijeron que la reparación sirvió, por
  activo y por técnico.
- **Mano de obra por persona y día**, **Carga de los técnicos** y las filas por técnico de
  **¿Sirvió?** son los informes de personas. Aparecen solo mientras el módulo **Informes de
  personas** está activo (Configuración → [Módulos](/settings/modules), un administrador); con el
  módulo desactivado, **¿Sirvió?** lista solo activos y se rechazan sus archivos PDF y Excel. Los
  registros pertenecen a la máquina, no a la persona.
- **Presupuesto** (después de Gasto por mes) compara el presupuesto de un sitio en un año fiscal con
  lo gastado, por código contable y por mes; con todos los sitios muestra cada sitio y un total por
  moneda (de los sitios con presupuesto; una nota dice cuánto gastaron los demás). Los repuestos cuentan al recibirse, con o sin orden de compra, no al usarse; las existencias
  iniciales de una importación no cuentan. Esto difiere a propósito de Gasto por mes, que cuenta solo
  las recepciones contra órdenes de compra. Si se usaron repuestos en un sitio que nunca se recibieron
  allí, una línea dice cuánto valían: ese valor no está en el presupuesto.
- Pulse **Exportar como CSV** en cualquier bloque para guardar exactamente lo que muestra.

**Consejo:** los informes también funcionan sin conexión; con conexión, los números de
confiabilidad se comparan con los del servidor.
