---
title: Activo
video:
---
Una máquina, subconjunto o posición en una sola página: sus datos y estado, la etiqueta QR, las
órdenes de trabajo, documentos, repuestos e historial. Si se abre al escanear una etiqueta,
empieza con lo que su rol necesita primero.

## Qué puede hacer

- Lea primero la **Nota de la máquina**, arriba: qué falla y qué hacer antes de arrancar. Los
  técnicos y superiores la escriben con **Agregar una nota de la máquina** o **Editar nota** (un
  texto vacío la quita).
- Pulse **Máquina parada** cuando se detiene y **Máquina en marcha de nuevo** cuando vuelve a
  funcionar; el tiempo de paro y la confiabilidad se cuentan con esto. Si nadie dijo por qué se
  detuvo, los técnicos y superiores pueden elegir un **Motivo** junto a **Máquina en marcha de
  nuevo**; si lo dejan, queda **Sin especificar**.
- Los operadores también cierran un paro, lo haya registrado quien lo haya registrado: **Máquina en
  marcha de nuevo** aparece para un paro que el mecánico olvidó cerrar y para uno de un reporte o de
  un dispositivo LineKeeper, no solo para el propio. Los operadores no eligen el **Motivo**.
- Mientras una máquina está parada, los técnicos y superiores ven **Mientras está parada** bajo
  **Parada desde**: el mantenimiento planificado de la máquina (y de sus subconjuntos y posiciones)
  que vence en los próximos 14 días. **Hacerlo ahora** crea hoy esa orden de trabajo, con la lista
  de verificación del programa, en vez de esperar su anticipación; funciona sin conexión, y una
  segunda pulsación o un segundo teléfono siguen creando una sola orden. Los programas por medidor,
  las rondas de varias máquinas y los programas que absorben a otros no se crean antes desde aquí:
  **Abrir programa** lleva a ellos. Un programa que pide escanear la etiqueta tiene **Hacerlo
  ahora** solo para los gerentes.
- **Reportar un problema** (todos) o crear una **Nueva orden de trabajo** (técnicos y superiores).
  **Arreglo rápido**, a su lado, registra una reparación que acaba de hacer sin que nadie la hubiera
  anotado: elija el tiempo (ya hay 15 minutos marcados), añada lo que hizo por texto o por voz si
  quiere, y **Confirmar**: una orden de trabajo terminada marcada **Arreglo rápido**, con el tiempo
  como mano de obra. **Avisar al mecánico** envía unas palabras, una foto o una nota de voz a los técnicos
  del sitio sin crear una solicitud; los observadores no tienen ninguno de los dos botones.
- Los técnicos y superiores leen **Confiabilidad (últimos 90 días)** con **Repeticiones**:
  reparaciones que volvieron con el mismo código de problema dentro de 90 días de la anterior.
- Una nota arriba, **3 observaciones en 14 días: haga una orden de trabajo**, aparece para técnicos
  y superiores cuando tres observaciones (en cualquier estado) llegaron sobre esta máquina en 14
  días y desde entonces no se ha hecho ninguna orden de trabajo; abre **Nueva orden de trabajo**
  llenada con la observación más reciente. Para un gerente las observaciones solo de planta cuentan
  solo como cifra, así que el formulario se abre vacío, con la máquina.
- Pulse **PDF de la máquina** bajo **Confiabilidad** para una hoja imprimible de la máquina: elija
  **Últimos 90 días**, **Últimos 12 meses** o un **Rango personalizado** (hasta dos años) y muestra
  las paradas y sus horas por motivo (las subunidades y posiciones de la máquina cuentan con ella),
  el costo de mantenimiento, las tres causas principales y las repeticiones. Las líneas de costo
  solo las ven quienes ven costos; con un costo de una hora de paro fijado en Ajustes → Tema de
  documentos, añade el costo de las horas de avería. Necesita el servidor.
- Vea sus órdenes de trabajo (primero las abiertas), las **Posiciones** o el componente instalado,
  los medidores, los **Documentos**, la **Lista de materiales** y el **Historial** completo. Su filtro
  **Observaciones** lista las observaciones de los operadores con el **Visto por** y el **Arreglado
  por** del mecánico; un arreglo rápido es una sola línea, **Arreglo rápido**, con sus minutos y
  quién lo hizo.
- Cuando un gerente eligió una **Revisión del operador** para la máquina, todos menos un operador
  la leen entre los datos, con **Última:** la hora, quién y cuántos fueron un **No**; los técnicos,
  gerentes y administradores también tienen **Revisar la máquina** entre los botones (vea Revisar la
  máquina). El Historial muestra cada revisión como una línea, **Revisión**, con quién la hizo y
  cuántos fueron un **No**; abre la página de la revisión (vea Revisión). Mientras un momento en que
  se pide la revisión sigue sin respuesta, la misma fila dice **Revisión pendiente: después del
  lavado · desde 05:30**. Un **Lavado terminado** aparece en el Historial como una línea (vea
  Escanear); cuando el equipo respondió la lista de lavado de la máquina, esa línea dice además quién
  y cuántos fueron un **No**, y abre las respuestas.
- **Imprimir etiqueta** imprime la etiqueta QR de este activo.
- Una herramienta muestra **Herramienta** arriba: quién la tiene, **Sacar a mi nombre**, **Sacar…**,
  **Devolver** y sus salidas.
- Administradores: **Conectar dispositivo…** conecta un dispositivo LineKeeper On a esta máquina; sus
  paros llegan entonces aquí como tiempo de paro (vea Dispositivos LineKeeper en Configuración).
- Una máquina con un dispositivo LineKeeper On muestra **Preparación para la recuperación** después de
  Documentos (técnico y superiores, y observadores; solo con conexión): una fila por cada cosa que el
  dispositivo ha guardado para una recuperación - el programa del PLC, el proyecto de la HMI, los
  parámetros del variador, la identidad del controlador, la copia de la configuración del dispositivo
  y las grabaciones - cada una con una luz: **Guardado** (verde), **Desactualizado** (ámbar),
  **Falta** (roja) o **Desconocido** (una luz gris y hueca: el dispositivo no lo sabe, y eso nunca es
  buena noticia), cuándo se guardó y la nota del propio dispositivo. Es lo último que informó el
  dispositivo; si tiene más de un día, la página dice cuándo llamó por última vez. Abra **Gabinete de
  control** para ver los módulos que espera el programa guardado, con su número de catálogo y **Rev**
  (lo que espera el programa, no lo que está instalado), y **¿En existencia?**: el repuesto cuyo
  número de pieza del fabricante es ese número de catálogo (con o sin la letra de serie,
  `1734-IB8/C` = `1734-IB8`) y cuántos hay en el almacén de este sitio. La página solo lee; no se
  envía nada al dispositivo.
- Una máquina cuyo dispositivo LineKeeper On ha nombrado sus mecanismos (una compuerta, una entrada,
  una tapadora) muestra **Mapa de la máquina** después de Tiempo de paro (técnico y superiores, y
  observadores; solo con conexión): una pastilla por mecanismo con una luz y una palabra -
  **Hallazgo** (roja), **Más lento que antes** (ámbar) o **Nada señalado** (una luz gris y hueca: el
  dispositivo no tiene un hallazgo ni una lentitud para él, lo que no es lo mismo que estar en buen
  estado). Toque una pastilla para ver los **Registros que mencionan** ese nombre: las órdenes de
  trabajo y solicitudes abiertas de esta máquina, sus subconjuntos y posiciones, y los documentos y
  repuestos cuyo título, descripción o nombre lo dice. La coincidencia es solo por las palabras - un
  registro que llama al mecanismo de otra manera no aparece - y un nombre de menos de tres caracteres
  no coincide con nada.
- Una máquina cuyo dispositivo LineKeeper On ha leído su plano muestra **En el plano** en **Repuestos y
  lista de materiales**, después de **También compatible** (técnico y superiores, y observadores; solo con
  conexión): los números de pieza que imprime el plano, cada uno con el fabricante y las palabras, para
  qué sirve (**Para TS1, TS2 (temperature controller)**), la hoja y si alguien lo ha comprobado
  (**Comprobado**, **Sin comprobar**, **Leído con dudas**). Un número está **En las piezas de esta
  máquina** cuando una pieza con ese número ya encaja en la máquina, **En su catálogo** cuando esa
  pieza existe pero aún no encaja en esta máquina, y **No está en su catálogo** en los demás casos; los
  números se comparan exactos, no por serie ni por palabras. Los gerentes tienen **Añadir a esta
  máquina** (la pieza que ya tiene encaja en la máquina), **Añadir como pieza nueva** (una pieza nueva
  con el número y el plano en su descripción, y su vínculo con la máquina), **Añadir todos** (antes dice
  cuántos vínculos y piezas nuevas son) y **Ocultar** (el número pasa a **Ocultos**, de donde **Mostrar
  de nuevo** lo devuelve). Una pieza hecha desde el plano no tiene existencias: un número del plano no
  son existencias, y nadie ha comprobado que la pieza esté montada. El dispositivo nunca escribe una
  pieza; solo lo hace su toque, y la pieza se queda cuando el plano cambia.
- Una parada tras la cual el dispositivo LineKeeper On de la máquina vio algo muestra **Lo que vio la
  máquina** debajo, en **Tiempo de paro** (técnico y superiores, y observadores; solo con conexión): el
  dispositivo, si fue en la parada o unos minutos después de que empezó (un hallazgo suele abrirse uno
  o dos minutos más tarde), el hallazgo, los dos puntos entre los que está, dónde mirar y qué
  comprobar primero. Se conserva lo primero que el dispositivo dijo de una parada; un hallazgo
  posterior no lo reemplaza. Las mismas líneas aparecen en la orden de trabajo hecha desde la
  solicitud de la parada o la del hallazgo, y la página de escaneo de la máquina lista **La máquina
  vio:** en la parada. La página solo lee.
- Deje una **Nota de voz** sobre la máquina (**Grabar una nota de voz** en **Notas de voz**) y
  escuche las que dejaron otros. Una nota dura hasta 3 minutos y se guarda como una foto: se
  sincroniza después si no hay conexión y todos los que pueden ver el activo pueden escucharla. El
  Historial la muestra como **Nota de voz añadida**.
- Gerentes: **Editar**, **Agregar foto** o **Reemplazar foto**, y **Eliminar…**, que indica qué hay
  que mover o eliminar antes.

**Consejo:** la página lee este dispositivo, así que puede marcar un paro o reportar un problema
sin conexión; se sincroniza después.
