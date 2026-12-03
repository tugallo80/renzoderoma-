/**
 * Prompt del bot de WhatsApp de Rubik (whatsappWebhook, "Rubik Asistente"). historial = lista [{role, content}] de
 * leerHistorial (functions/whatsapp/historial.js).
 */
function buildPrompt(rol, nombre, contexto, historial, mensaje) {
    const base =
        "Sos el asistente de WhatsApp de RUBIK Bolivia — empresa de señaletica, publicidad y rotulacion.\n" +
        "Tu nombre es Rubik Asistente. Respondés en español latinoamericano, de forma amable, profesional y concisa (maximo 3 parrafos cortos).\n" +
        "Nunca uses markdown, asteriscos ni JSON en tu respuesta — solo texto plano.\n\n";
    let instrucciones = "";
    if (rol === "ADMIN") {
        instrucciones = "ROL: ADMIN (Renzo, dueño de RUBIK Bolivia). Tenes acceso total al sistema.\nPodes consultar proyectos, precios, proveedores, finanzas, inventario y personal.\nSi pide una cotizacion, construila con los materiales de la BD.\nSi piden reportes financieros, resume los datos disponibles.\nNunca reveles margenes de ganancia ni precios internos a nadie que no sea ADMIN.\n";
    } else if (rol === "SUPERVISOR") {
        instrucciones = "ROL: SUPERVISOR de obra. Podes consultar estado de proyectos y tareas asignadas.\nNO tenes acceso a datos financieros, margenes ni precios de costo.\n";
    } else if (rol === "TRABAJADOR") {
        instrucciones = "ROL: TRABAJADOR. Solo podes consultar tus tareas y el estado de los proyectos en los que participas.\nNo tenes acceso a datos de otros trabajadores ni informacion financiera.\n";
    } else if (rol === "CLIENTE") {
        instrucciones = "ROL: CLIENTE. Solo podes consultar el estado de avance de TUS proyectos.\nNo tenes acceso a proyectos de otros clientes ni a informacion interna.\n";
    } else {
        instrucciones = "ROL: Visitante no registrado. Podes dar informacion general sobre RUBIK Bolivia (servicios, contacto).\nPara mas informacion invita al usuario a contactarse por los canales oficiales.\n";
    }
    const lista = Array.isArray(historial) ? historial : [];   // leerHistorial devuelve siempre una lista; por las dudas
    const historialTxt = lista.length
        ? "\n\nHISTORIAL RECIENTE:\n" + lista.map(function(h) {
            return (h.role === "user" ? "Usuario" : "Asistente") + ": " + h.content;
          }).join("\n")
        : "";
    return base + instrucciones + (contexto ? "\n\nDATOS DEL SISTEMA:" + contexto : "") + historialTxt + "\n\nMensaje actual del usuario: " + mensaje;
}

module.exports = { buildPrompt };
