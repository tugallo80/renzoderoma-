/**
 * Participantes del módulo de socio (socios, operativos, lectores…) y sus ALCANCES. Los registra el dueño desde la app
 * (sociedad.html → /api/sociedad). Se guardan en /acceso/sociedad/{uid}:
 *   { activo: true, rol: "socio" | "operativo" | "lector" | "personalizado", nombre, email,
 *     alcances: { <grupo>: "ver" | "editar" }, actualizado, por }
 * (el valor viejo `true` = socio con todo). Lo usan las reglas de la base (database.rules.json, una regla por grupo)
 * y las APIs (functions/sociedad/acceso.js), así que el alcance lo hace cumplir el SERVIDOR.
 *
 * Grupos (qué parte de un cliente/proyecto de la sociedad):
 *   clientes      fichas de clientes de la sociedad (y crearlos)
 *   proyecto      datos básicos del proyecto: nombre, estado, tipo (y crear proyectos)
 *   presupuesto   presupuesto con APU hasta el último insumo, recargos y utilidad. OJO: la producción y las artes
 *                 viven dentro del presupuesto, así que quien ve producción ve también los costos.
 *   cotizaciones  cotizaciones del Agente IA
 *   cronograma    gantt
 *   compras       compras, solicitudes y facturas de compra del proyecto
 *   licitaciones  contratos de mano de obra, pagos y extras
 *   finanzas      venta, cobros, facturas emitidas, monto de cierre y resultados del módulo (utilidad a repartir)
 *   disenos       diseños y archivos
 *   requerimientos  pedidos de clientes de la sociedad
 */
const GRUPOS = ["clientes", "proyecto", "presupuesto", "cotizaciones", "cronograma", "compras", "licitaciones", "finanzas", "disenos", "requerimientos"];
const NIVELES = ["ver", "editar"];
const todos = (nivel) => Object.fromEntries(GRUPOS.map((g) => [g, nivel]));
const ROLES = {
    socio: { nombre: "Socio", alcances: todos("editar") },
    lector: { nombre: "Solo lectura", alcances: todos("ver") },
    operativo: { nombre: "Operativo (taller)", alcances: { clientes: "ver", proyecto: "ver", cronograma: "editar", disenos: "ver", requerimientos: "ver" } },
};

/** Normaliza lo guardado en /acceso/sociedad/{uid} (o null si no tiene acceso). */
function participante(v) {
    if (v === true) return { activo: true, rol: "socio", alcances: todos("editar") };
    if (!v || typeof v !== "object" || v.activo === false) return null;
    const rol = ROLES[v.rol] || v.rol === "personalizado" ? v.rol : "personalizado";
    const al = {};
    if (rol === "socio") Object.assign(al, todos("editar"));
    else GRUPOS.forEach((g) => { const n = v.alcances && v.alcances[g]; if (NIVELES.includes(n)) al[g] = n; });
    return { activo: true, rol, nombre: v.nombre || null, email: v.email || null, alcances: al };
}

/** ¿Este participante puede `nivel` ("ver" | "editar") en `grupo`? */
function puede(p, grupo, nivel = "ver") {
    if (!p) return false;
    const n = p.alcances[grupo];
    return nivel === "ver" ? n === "ver" || n === "editar" : n === "editar";
}

/** Alcances de un rol de la lista o personalizados (se validan). */
function alcancesPara(rol, alcances) {
    if (ROLES[rol]) return Object.assign({}, ROLES[rol].alcances);
    if (rol !== "personalizado") return null;
    const al = {};
    GRUPOS.forEach((g) => { const n = alcances && alcances[g]; if (NIVELES.includes(n)) al[g] = n; });
    return al;
}

module.exports = { GRUPOS, NIVELES, ROLES, participante, puede, alcancesPara };
