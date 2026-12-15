---
title: Importar paros
video:
---
Traiga el historial de paros de la planta desde una hoja de cálculo, una fila por paro: una máquina,
cuándo se detuvo, cuándo volvió a funcionar, por qué. La usan los gerentes y administradores, y
necesita conexión con el servidor.

## Qué puede hacer

- Elija un **Archivo CSV o Excel** (.csv o .xlsx; un libro con varias hojas pregunta qué **Hoja**), o
  pegue filas en **O pegue las filas**. **Descargar una plantilla** da un archivo con las columnas
  correctas; **Libro de Excel** guarda todas las plantillas en un solo .xlsx (también en
  lnkeep.tech/up/templates).
- Revise las **Columnas**: activo (el código o el nombre de la máquina), inicio, fin (o minutos / horas
  de paro), motivo, nota, orden de trabajo, planta. Cada columna va a un campo, o se ignora.
- El motivo puede ser uno integrado (avería, planificado, cambio, sin operador, sin material, error
  del operador, material defectuoso, sin especificar, otro) o su propia palabra: un motivo desconocido
  se crea en la planta, como en Configuración → Motivos de paro. Un motivo vacío es **Sin
  especificar**.
- Una fila sin fin es un paro que sigue: uno por máquina, y ninguno para una máquina que ya está parada.
- Defina qué hacer **Cuando ya existe un registro** (la misma máquina con el mismo inicio): informarlo
  como problema, o actualizar su fin, motivo, nota y orden de trabajo desde el archivo. El inicio nunca
  cambia.
- Lea la **Vista previa** y pulse **Importar**. Los paros aparecen en el historial de cada máquina y en
  el informe de paros.

**Consejo:** las fechas se leen como `AAAA-MM-DD HH:MM` o `AAAA-MM-DD` (el inicio de ese día; su final
para el fin), en la zona horaria de la planta. Una fecha escrita en Excel llega tal cual.
