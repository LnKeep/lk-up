// Google Play listing texts for the LK Up Android app (store/android/README.md). The same claims as
// the App Store texts (store/ios/tools/listing-text.mjs), without the iOS-only wording; every claim
// is "Available" in docs/FEATURE_STATUS.md. `node store/android/tools/listing-text.mjs` prints the lengths.
export const title = "LineKeeper Up"; // 30 max
export const shortDescription =
  "Work orders, machine QR codes and preventive maintenance on your plant's server."; // 80 max
export const fullDescription = `LineKeeper Up puts your plant's maintenance system (CMMS) in every technician's pocket. Open a work order, take a photo, log your time and parts, get it approved and close it out, even where there is no signal.

The app is the phone side of LineKeeper Up. It connects to the LineKeeper Up server that runs inside your own plant, on a Mac or a Windows PC on your network (free, lnkeep.tech/up). Your data stays on your server; LineKeeper does not receive it. You need that server before the app can show you anything.

WHAT YOU AND YOUR TEAM CAN DO
• Work orders with photos, comments, checklists, a timer, labour, parts, signatures, approvals and a full history.
• Report a problem in seconds: scan the QR code on a machine, describe it, add a photo. Requesters follow the status of what they reported.
• Preventive maintenance by calendar or by meter, and inspection rounds over several assets.
• Assets with a hierarchy, locations, QR labels, documents, downtime history and reports.
• Parts and storerooms with minimum levels, and parts used on every work order.
• Four roles, from requester to administrator, so everyone sees what they need.
• English and Spanish.

BUILT FOR THE FLOOR
The app keeps its own copy of your data and a queue of your changes. Work in a dead spot behind the machines; everything syncs by itself when the phone is back in range of the plant network or your VPN.

SIGNING IN
Your administrator invites you with a code or a QR code. Scan it once and the app remembers the server. It checks the server's certificate the first time and refuses to talk to any other server afterwards.

YOUR DATA STAYS WITH YOU
No account with us, no ads, no analytics, no tracking. Everything lives on your plant's server and in the app's own storage on your phone.

GETTING STARTED
1. Install the free LineKeeper Up server on a Mac or a Windows PC in your plant (lnkeep.tech/up) and follow the setup assistant.
2. Open this app and scan the QR code the assistant shows.
3. Create your first work order.

Questions? lnkeep.tech/support.html`; // 4000 max

export const releaseNotes =
  "Everything since the last Android build: a work order timer, rounds over several machines, a calendar, procedures with a finger signature, PM by meter, failure codes with MTBF, purchase orders and several storerooms, work order templates and approvals, floor plans, reports and dashboards, Light, Dark and High contrast themes, two-step sign-in, switching the person on a shared phone, and a faster first sync. Fixes for photos, restricted PDFs and offline work. Needs LineKeeper Up server 0.18.x."; // 500 max

// Spanish (es-ES / es-419 in the console): the app itself is bilingual; the store page follows.
export const es = {
  title: "LineKeeper Up",
  shortDescription:
    "Órdenes de trabajo, códigos QR y mantenimiento preventivo en su propia planta.", // 80 max
  fullDescription: `LineKeeper Up pone el sistema de mantenimiento (CMMS) de su planta en el bolsillo de cada técnico. Abra una orden de trabajo, tome una foto, registre su tiempo y las piezas, consiga la aprobación y ciérrela, incluso donde no hay señal.

La aplicación es el lado telefónico de LineKeeper Up. Se conecta al servidor LineKeeper Up que funciona dentro de su propia planta, en un Mac o un PC con Windows de su red (gratis, lnkeep.tech/up). Sus datos se quedan en su servidor; LineKeeper no los recibe. Necesita ese servidor antes de que la aplicación le muestre algo.

QUÉ PUEDEN HACER USTED Y SU EQUIPO
• Órdenes de trabajo con fotos, comentarios, listas de verificación, temporizador, mano de obra, piezas, firmas, aprobaciones e historial completo.
• Informar de un problema en segundos: escanee el código QR de una máquina, descríbalo, añada una foto. Quien lo informó sigue el estado.
• Mantenimiento preventivo por calendario o por contador, y rondas de inspección por varios activos.
• Activos con jerarquía, ubicaciones, etiquetas QR, documentos, historial de paradas e informes.
• Piezas y almacenes con niveles mínimos, y piezas usadas en cada orden de trabajo.
• Cuatro roles, de solicitante a administrador, para que cada uno vea lo que necesita.
• Inglés y español.

HECHA PARA LA PLANTA
La aplicación guarda su propia copia de los datos y una cola de sus cambios. Trabaje en una zona sin cobertura detrás de las máquinas; todo se sincroniza solo cuando el teléfono vuelve a la red de la planta o a su VPN.

INICIAR SESIÓN
Su administrador le invita con un código o un código QR. Escanéelo una vez y la aplicación recuerda el servidor. Comprueba el certificado del servidor la primera vez y después se niega a hablar con cualquier otro servidor.

SUS DATOS SE QUEDAN CON USTED
Sin cuenta con nosotros, sin anuncios, sin analítica, sin rastreo. Todo vive en el servidor de su planta y en el almacenamiento de la aplicación en su teléfono.

PRIMEROS PASOS
1. Instale el servidor gratuito LineKeeper Up en un Mac o un PC con Windows de su planta (lnkeep.tech/up) y siga el asistente de configuración.
2. Abra esta aplicación y escanee el código QR que muestra el asistente.
3. Cree su primera orden de trabajo.

¿Preguntas? lnkeep.tech/support.html`,
};

if (process.argv[1]?.endsWith("listing-text.mjs"))
  console.log({
    title: title.length,
    shortDescription: shortDescription.length,
    fullDescription: fullDescription.length,
    releaseNotes: releaseNotes.length,
    es_short: es.shortDescription.length,
    es_full: es.fullDescription.length,
  });
