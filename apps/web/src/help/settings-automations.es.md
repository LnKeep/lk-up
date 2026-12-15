---
title: Automatizaciones
video:
---
Reglas que enrutan solicitudes, asignan trabajo y escalan lo que espera. Para gerentes y
administradores; las reglas viven en el servidor, así que esta página funciona con conexión.

## Qué es una regla

Una regla es **cuando** ocurre algo (o algo ha esperado demasiado), **dónde** (un sitio, o todos los
sitios para un administrador), **solo si** se cumplen algunas condiciones y **entonces** de una a
cinco acciones. Las reglas se prueban en el orden de la lista, y **Subir** y **Bajar** cambian ese
orden: cuando un evento inicia varias reglas, se ejecutan en ese orden, así que si dos llenan el
mismo campo gana la que está más arriba en la lista. Cada regla se puede activar y desactivar; una
regla que se desactivó sola dice por qué. Puede tener hasta 50 reglas por sitio y 50 para todos
los sitios.

Una regla para todos los sitios funciona en los sitios donde la persona que la guardó tiene un
rol. Su página los lista en **Funciona en**, y la lista muestra una nota discreta cuando no son
todos los sitios. Una solicitud de cualquier otro sitio no coincide; eso no es un fallo.

## Qué inicia una regla

- **Eventos**: se crea una solicitud, se crea una orden de trabajo, cambia de estado o se termina,
  una máquina se detiene o vuelve a funcionar, una pieza baja de su mínimo.
- **Esperas**: una solicitud sigue nueva, una orden de trabajo sigue sin responsable, no se empieza,
  está vencida o sigue en espera, una máquina sigue detenida, una orden de compra espera
  aprobación. Usted indica los minutos y puede repetir cada cierto tiempo hasta diez veces.

Una espera vigila solo lo que empieza a esperar **después** de que la regla comenzó. Una regla
nueva no le avisa de todo lo que ya llevaba días esperando.

## Solo si

Las condiciones acotan una regla: un activo (cuenta también todo lo que está debajo), una
categoría, una prioridad, un tipo, el estado nuevo, un motivo de parada o **Durante el turno**.
Todas las condiciones que agregue deben cumplirse. Para "esto o aquello", haga dos reglas.

## Qué puede hacer una regla

- **Asignar a** una persona o al responsable de la categoría; **Definir el equipo**; **Subir la
  prioridad**; **Definir la categoría**; **Definir el plazo**. Solo llenan un campo vacío o suben;
  nunca sobrescriben lo que eligió una persona. (Un límite: una elección hecha sin conexión en un
  teléfono que llega al servidor después de que la regla llenó el mismo campo no gana; aparece como
  una nota de conflicto.)
- **Crear una orden de trabajo** desde una plantilla cuando una máquina se detiene o se termina una
  orden.
- **Avisar** a personas: personas con nombre, un equipo, los gerentes del sitio, el responsable de la
  orden o el responsable de la categoría. Solo reciben el aviso si pueden leer el registro. Una nota
  puede usar `{number}`, `{title}`, `{asset}`, `{site}`, `{minutes}` y `{rule}`.
- **Enviar a un webhook** (administradores): el evento sale como cualquier otro envío de webhook,
  con el tipo `automation.fired`.

Una regla nunca cierra una orden de trabajo, cambia un estado, aprueba, borra ni toca dinero o
inventario.

## Como quién actúa una regla

La persona que guardó la regla por última vez es su **propietaria**. Cada cambio de la regla se
comprueba como si esa persona lo hiciera a mano, en ese momento. Si la propietaria pierde el
derecho (por ejemplo, ya no es gerente del sitio), la regla **se desactiva sola** en su próxima
ejecución y avisa a los administradores y a la propietaria. Ábrala, edítela y guárdela para
hacerse cargo.

Una regla también se desactiva sola cuando sus acciones fallan cinco veces seguidas, o cuando
supera las 60 ejecuciones por minuto durante tres minutos seguidos (un bucle, o una integración
rota). Una ráfaga sola — un lote grande de solicitudes que llega de golpe, o un generador que crea
muchas órdenes de trabajo — no cuenta: la regla se ejecuta 60 veces ese minuto y omite el resto,
que **no se reintenta** (el registro de ejecuciones lo dice). Una regla de espera respeta el mismo
límite: lo que vence a la vez se dispara 60 por minuto y el resto un minuto después, sin perder
nada.

## Modelos

**Desde un modelo** llena el formulario con una regla común: **Enrutar solicitudes**, **La línea
está parada**, **La solicitud espera** y **Prioridad alta sin asignar**. No se guarda nada hasta
que pulse **Agregar regla**.

## Probar con un registro

En la página de una regla, escriba un número (o la máquina, para una parada) y pulse **Probar**. El
servidor dice si la regla coincide con ese registro y qué haría cada acción ("Definiría la
categoría Eléctrica", "Omitiría: ya asignada"). No se cambia nada.

## El registro de ejecuciones

Cada vez que una regla se ejecuta se guarda una línea durante 30 días: cuándo, el registro, el
resultado y una línea por acción con su motivo, las personas avisadas y la orden de trabajo creada.
Filtre por **Listo**, **Omitido**, **Falló** o **En espera**. Una ejecución se lleva a cabo un
momento después de crearse; si entretanto el registro cambió y la regla ya no le corresponde, o se
movió a otro sitio, la ejecución se omite. Los administradores leen el registro de todas las
reglas; los gerentes, el de los sitios que dirigen.

## Enrutar solicitudes

El responsable de una categoría sigue donde estaba: recibe el aviso de una solicitud nueva y se
rellena al aceptar la solicitud. Para enrutar por máquina o sitio, use una regla como **Enrutar
solicitudes**.
