const element = id => document.getElementById(id);
const announce = message => { element("estado").textContent = message; };
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const MAX = 8_000_000;
const PREFIX = encoder.encode("MCG1");
const DRIVE = "https://www.googleapis.com/drive/v3";
const UPLOAD = "https://www.googleapis.com/upload/drive/v3/files";
const fromHex = value => Uint8Array.from(value.match(/../g), byte => parseInt(byte, 16));
const ID = /^[a-zA-Z0-9_-]{10,150}$/;
let db, config, snapshot, token, expires = 0, oauth, pending = false;
let pages = [];
let view = "inicio";
let detail = null;
let visibleRows = 30;
const eur = new Intl.NumberFormat("es-ES", {style: "currency", currency: "EUR"});
const labels = {
  party:"Tercero", number:"Factura", date:"Fecha", total:"Total", sentido:"Sentido", name:"Proveedor",
  product:"Producto", supplier:"Proveedor", quantity:"Cantidad", unit:"Unidad", net:"Sin IVA", gross:"Con IVA", vat:"IVA",
  ejercicio:"Ejercicio", mes:"Mes", ingresos:"Ingresos", gastos:"Gastos", resultado:"Resultado",
  actividad:"Actividad", cuota_anual:"Previsión anual", saldo_4T:"Saldo previsto 4T", estado:"Estado", tipo:"Tipo",
  origen:"Origen", archivo:"Archivo", id:"Referencia", desk:"Caja", opening:"Fondo inicial",
  cash_sales:"Ventas en efectivo", other_in:"Otros ingresos", expenses:"Gastos", withdrawals:"Retiradas",
  physical:"Efectivo contado", expected:"Efectivo esperado", difference:"Diferencia", account:"Cuenta",
  description:"Concepto", categoria:"Categoría", amount:"Importe", until:"Hasta", received:"Recepción"
};
const money = new Set(["total", "net", "gross", "vat", "ingresos", "gastos", "resultado", "cuota_anual", "saldo_4T", "opening", "cash_sales", "other_in", "expenses", "withdrawals", "physical", "expected", "difference", "amount"]);

function openDb() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("montecorvaz-movil", 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore("app");
      request.result.createObjectStore("queue");
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function storage(store, method, ...args) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, ["put", "delete"].includes(method) ? "readwrite" : "readonly");
    const request = tx.objectStore(store)[method](...args);
    tx.oncomplete = () => resolve(request.result);
    tx.onabort = () => reject(tx.error);
    tx.onerror = () => reject(tx.error);
  });
}

function combined(...arrays) {
  const result = new Uint8Array(arrays.reduce((size, array) => size + array.length, 0));
  let offset = 0;
  for (const array of arrays) {
    result.set(array, offset);
    offset += array.length;
  }
  return result;
}

async function seal(data) {
  const raw = encoder.encode(JSON.stringify(data));
  if (raw.length > MAX) throw Error("El lote supera el tamaño permitido.");
  return encrypt(raw, "entrada");
}

async function encrypt(raw, purpose) {
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt({
    name:"AES-GCM", iv:nonce, additionalData:encoder.encode("MCG1" + purpose)
  }, config.key, raw);
  return combined(PREFIX, nonce, new Uint8Array(encrypted));
}

async function openPacket(buffer) {
  const signed = new Uint8Array(buffer);
  const data = signed.slice(0, -64);
  if (!await crypto.subtle.verify("Ed25519", config.signer, signed.slice(-64), data))
    throw Error("La firma de Windows no coincide.");
  if (data.length < 32 || data.length > MAX + 32 || decoder.decode(data.slice(0, 4)) !== "MCG1")
    throw Error("Copia de consulta inválida.");
  const raw = await crypto.subtle.decrypt({
    name:"AES-GCM", iv:data.slice(4, 16), additionalData:encoder.encode("MCG1consulta")
  }, config.key, data.slice(16));
  const result = JSON.parse(decoder.decode(raw));
  if (result.version !== 1 || !Number.isFinite(Date.parse(result.published))
      || ["facturas","envios","cierres","precios","proveedores","impuestos"].some(key => !Array.isArray(result[key]))
      || ["caja","bancos"].some(key => key in result && !Array.isArray(result[key])))
    throw Error("Copia de consulta incompatible.");
  return result;
}

function encodeFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result.split(",", 2)[1]);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

function showPages() {
  element("paginas").replaceChildren(...pages.map((file, index) => {
    const li = document.createElement("li");
    li.textContent = file.name + " ";
    const remove = document.createElement("button");
    remove.textContent = "Quitar";
    remove.onclick = () => { pages.splice(index, 1); showPages(); };
    li.append(remove);
    return li;
  }));
}

const PAGE_BUDGET = 5_800_000;
const ORIGINAL_CHUNK = 4_000_000;
const photoTypes = new Set(["image/jpeg", "image/png", "image/webp"]);

async function compressPhoto(file, budget) {
  const image = await createImageBitmap(file, {imageOrientation:"from-image"});
  try {
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d", {alpha:false});
    const edge = Math.max(image.width, image.height);
    for (const limit of [3200, 2600, 2100, 1700]) {
      const scale = Math.min(1, limit / edge);
      canvas.width = Math.max(1, Math.round(image.width * scale));
      canvas.height = Math.max(1, Math.round(image.height * scale));
      context.fillStyle = "#fff";
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      for (const quality of [0.88, 0.78, 0.68]) {
        const jpeg = await new Promise(resolve => canvas.toBlob(resolve, "image/jpeg", quality));
        if (jpeg?.size && jpeg.size <= budget) return jpeg;
      }
    }
    throw Error("Una foto supera el espacio disponible para una copia legible. Captura la hoja más cerca, sin fondo.");
  } finally {
    image.close();
  }
}

async function preparePages(files) {
  const size = files.reduce((total, file) => total + file.size, 0);
  if (size <= PAGE_BUDGET) return files;
  const fixedSize = files.filter(file => !photoTypes.has(file.type)).reduce((sum, file) => sum + file.size, 0);
  const photos = files.filter(file => photoTypes.has(file.type));
  const available = PAGE_BUDGET - fixedSize;
  if (!photos.length || available <= 0)
    throw Error("Los PDF superan el espacio del envío. Los PDF se conservan sin compresión.");
  const budget = Math.floor(available / photos.length);
  const prepared = [];
  for (const file of files) {
    prepared.push(!photoTypes.has(file.type) || file.size <= budget ? file : await compressPhoto(file, budget));
  }
  return prepared;
}

async function preserveOriginal(file, operation, page) {
  const parts = Math.ceil(file.size / ORIGINAL_CHUNK);
  const originals = [];
  for (let part = 0; part < parts; part++) {
    const title = "original-" + operation + "-" + (page + 1) + "-" + (part + 1) + ".mcg";
    const header = encoder.encode(JSON.stringify({
      operation, page:page + 1, part:part + 1, parts, name:file.name, type:file.type
    }) + "\n");
    const bytes = new Uint8Array(await file.slice(part * ORIGINAL_CHUNK, (part + 1) * ORIGINAL_CHUNK).arrayBuffer());
    originals.push({title, packet:await encrypt(combined(header, bytes), "original")});
  }
  return originals;
}

async function save() {
  if (!config) throw Error("Configura primero la conexión y la clave.");
  const transcript = element("dictado").value.trim();
  if (!pages.length && !transcript) throw Error("Añade una página o escribe una nota.");
  if (pages.length > 12) throw Error("Máximo 12 páginas por factura.");

  const selected = pages.slice();
  const button = element("guardar");
  if (button.disabled) return;
  button.disabled = true;
  try {
    announce("Preparando las páginas y guardando los originales…");
    const operation = crypto.randomUUID().replaceAll("-", "");
    const prepared = await preparePages(selected);
    const encoded = [];
    const originals = [];
    for (const [index, page] of prepared.entries()) {
      encoded.push(await encodeFile(page));
      if (page !== selected[index]) originals.push(...await preserveOriginal(selected[index], operation, index));
    }
    const packet = await seal({operation, kind:selected.length ? "factura" : "dictado",
                               transcript, pages:encoded});
    try {
      await storage("queue", "put", {operation, packet, originals}, operation);
    } catch (error) {
      if (error.name === "QuotaExceededError")
        throw Error("No hay espacio suficiente en el teléfono. Las páginas siguen seleccionadas.");
      throw error;
    }
    pages = pages.filter(file => !selected.includes(file));
    if (element("dictado").value.trim() === transcript) element("dictado").value = "";
    showPages();
    await queueCount();
    announce("Guardado en el teléfono.");
    if (navigator.onLine && Date.now() < expires) await sync();
  } finally {
    button.disabled = false;
  }
}

async function queueCount() {
  const entries = await storage("queue", "getAll");
  element("cola").textContent = entries.length + " envíos pendientes de confirmación de Windows.";
}

async function drive(url, options = {}) {
  const response = await fetch(url, {...options, headers:{...options.headers, Authorization:"Bearer " + token}});
  if (response.status === 401) {
    expires = 0;
    throw Error("La sesión de Google ha caducado. Pulsa Conectar con Drive.");
  }
  return response;
}

async function index(folder, name, page) {
  const params = new URLSearchParams({q:"'" + folder + "' in parents and trashed=false and " + name,
    fields:"nextPageToken,files(id,name,size,appProperties)", orderBy:"name desc", pageSize:"40"});
  if (page) params.set("pageToken", page);
  const response = await drive(DRIVE + "/files?" + params);
  if (!response.ok) throw Error("Drive no autoriza la lectura de la carpeta.");
  return response.json();
}

async function checkIntakeFolder(folderId = config.inbox) {
  const fields = "id,mimeType,trashed,capabilities(canAddChildren)";
  const response = await drive(DRIVE + "/files/" + folderId + "?fields=" + fields);
  if ([403, 404].includes(response.status)) {
    element("autorizar-entrada").hidden = false;
    throw Error("Drive no autoriza a esta aplicación a abrir la carpeta de entrada (HTTP " +
      response.status + "). Revisa la entrada privada en Ajustes. El envío sigue en el teléfono.");
  }
  if (!response.ok) throw Error("No se pudo consultar la carpeta de entrada (HTTP " + response.status + ").");
  const folder = await response.json();
  if (folder.id !== folderId || folder.trashed ||
      folder.mimeType !== "application/vnd.google-apps.folder" || folder.capabilities?.canAddChildren !== true)
    throw Error("La carpeta de entrada no permite añadir archivos. El envío sigue en el teléfono.");
}

async function uploadPacket(entry, item, title) {
  if (item.confirmed) return;
  if (!item.driveId) {
    const response = await drive(DRIVE + "/files/generateIds?count=1");
    if (!response.ok) throw Error("Drive no ha reservado el identificador de envío.");
    item.driveId = (await response.json()).ids[0];
    if (!ID.test(item.driveId)) throw Error("Identificador de Drive inválido.");
    await storage("queue", "put", entry, entry.operation);
  }
  const boundary = "MCG" + crypto.randomUUID();
  const checksum = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", item.packet)),
                              value => value.toString(16).padStart(2, "0")).join("");
  const metadata = JSON.stringify({id:item.driveId, name:title,
    parents:[config.inbox], appProperties:{mc_sha256:checksum}});
  let response;
  let phase = "crear el archivo";
  if (item.packet.byteLength > 4_500_000) {
    response = await drive(UPLOAD + "?uploadType=resumable", {method:"POST",
      headers:{"Content-Type":"application/json; charset=UTF-8",
               "X-Upload-Content-Type":"application/octet-stream",
               "X-Upload-Content-Length":String(item.packet.byteLength)}, body:metadata});
    if (response.ok) {
      const session = response.headers.get("Location");
      if (!session || new URL(session).origin !== new URL(UPLOAD).origin)
        throw Error("Drive no devolvió una sesión de subida válida. El envío sigue en el teléfono.");
      phase = "transferir el archivo";
      response = await drive(session, {method:"PUT",
        headers:{"Content-Type":"application/octet-stream"}, body:item.packet});
    }
  } else {
    const body = new Blob(["--" + boundary + "\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n",
      metadata, "\r\n--" + boundary + "\r\nContent-Type: application/octet-stream\r\n\r\n", item.packet,
      "\r\n--" + boundary + "--\r\n"]);
    response = await drive(UPLOAD + "?uploadType=multipart", {method:"POST",
      headers:{"Content-Type":"multipart/related; boundary=" + boundary}, body});
  }
  if (response.status === 409) {
    const check = await drive(DRIVE + "/files/" + item.driveId + "?fields=id,name,parents,appProperties");
    if (!check.ok) throw Error("Drive no ha confirmado el envío anterior.");
    const file = await check.json();
    if (!file.parents?.includes(config.inbox) || file.name !== title || file.appProperties?.mc_sha256 !== checksum)
      throw Error("El archivo reservado no coincide con el envío.");
  } else if (!response.ok) {
    throw Error("Drive falló al " + phase + " (HTTP " + response.status + "). Sigue guardado en el teléfono.");
  }
  item.confirmed = true;
  await storage("queue", "put", entry, entry.operation);
}

async function upload(entry) {
  for (const original of entry.originals ?? []) await uploadPacket(entry, original, original.title);
  await uploadPacket(entry, entry, "entrada-" + entry.operation + ".mcg");
  // Drive confirma el almacenamiento; la consulta firmada confirma la recepción.

}

async function clearConfirmed(rows) {
  const received = new Set(rows.filter(row => row.origen === "Android").map(row => row.id));
  for (const entry of await storage("queue", "getAll")) {
    if (entry.confirmed && received.has(entry.operation))
      await storage("queue", "delete", entry.operation);
  }
}

async function sync() {
  if (pending || !config || !navigator.onLine || !token || Date.now() >= expires) return;
  pending = true;
  announce("Actualizando datos de Drive…");
  try {
    let uploadError;
    try {
      const entries = await storage("queue", "getAll");
      const unsent = entries.filter(entry => !entry.confirmed);
      if (unsent.length) await checkIntakeFolder();
      for (const entry of unsent) await upload(entry);
    } catch (error) {
      uploadError = error;
      if (Date.now() >= expires) throw error;
    }
    const list = await index(config.query, "name contains 'consulta-'");
    const file = list.files.find(item => /^consulta-\d{8}T\d{12}-consulta-[a-f0-9]{64}\.[a-f0-9]{16}\.mcg$/.test(item.name));
    if (file) {
      if (!ID.test(file.id) || !Number.isFinite(Number(file.size)) || Number(file.size) > MAX + 96)
        throw Error("La copia publicada supera el límite.");
      const response = await drive(DRIVE + "/files/" + file.id + "?alt=media");
      if (!response.ok) throw Error("No se pudo leer la última consulta de Drive.");
      const bytes = await response.arrayBuffer();
      const next = await openPacket(bytes);
      if (!snapshot || Date.parse(next.published) >= Date.parse(snapshot.published)) {
        await storage("app", "put", bytes, "snapshot");
        snapshot = next;
        await clearConfirmed(next.envios);
      }
    }
    render();
    if (uploadError) {
      const status = file ? "Consulta actualizada. " : "";
      announce(status + uploadError.message);
    } else if (!file) {
      announce("Drive conectado. No hay una publicación de Windows disponible.");
    } else {
      announce("Datos sincronizados con Drive.");
    }
  } finally {
    pending = false;
    await queueCount();
  }
}

function setView(next, breakdown = null) {
  view = next;
  detail = breakdown;
  for (const id of ["inicio","ajustes"]) element(id).hidden = next !== id;
  element("captura").hidden = next !== "ajustes";
  const lists = !["inicio","ajustes"].includes(next);
  element("consultar").hidden = !lists;
  element("alternar-facturas").hidden = !["envios","facturas"].includes(next);
  for (const button of element("navegar").querySelectorAll("button")) {
    if (button.dataset.view === (next === "facturas" ? "envios" : next))
      button.setAttribute("aria-current","page");
    else button.removeAttribute("aria-current");
  }
  if (lists) {
    element("apartado").value = next;
    element("titulo-apartado").textContent = breakdown?.label ?? element("apartado").selectedOptions[0].textContent;
    element("alternar-facturas").textContent = next === "facturas" ? "Ver bandeja de revisión" : "Ver facturas registradas";
  }
  visibleRows = 30;
  render();
}

function selectedRange() {
  const year = Number(element("ejercicio").value);
  const period = element("periodo").value;
  const month = period.startsWith("T") ? (Number(period[1])-1)*3+1 : Number(period) || 1;
  const count = period.startsWith("T") ? 3 : period ? 1 : 12;
  const first = new Date(Date.UTC(year,month-1,1));
  const last = new Date(Date.UTC(year,month-1+count,0));
  const iso = date => date.toISOString().slice(0,10);
  if (period === "dia") {
    const day = element("dia").value;
    if (!day.startsWith(year + "-")) return null;
    return {start:day,end:day,days:1,months:0};
  }
  return {start:iso(first),end:iso(last),days:(last-first)/86400000+1,months:count};
}

function periodMatches(row) {
  const range = selectedRange();
  if (!range) return false;
  if (row.until) return row.date >= range.start && row.until <= range.end;
  if (row.mes && row.ejercicio) {
    const first = String(row.ejercicio)+"-"+String(row.mes).padStart(2,"0")+"-01";
    return Boolean(range.months && first >= range.start && first <= range.end);
  }
  const date = row.date || row.received;
  if (date) return date >= range.start && date <= range.end;
  if (row.ejercicio) return !element("periodo").value && String(row.ejercicio) === element("ejercicio").value;
  return !element("periodo").value;
}

function knownMoney(value) {
  return value == null || value === "" || !Number.isFinite(Number(value)) ? null : Math.round(Number(value)*100);
}

function showEconomy() {
  const sources = snapshot ?? {};
  const yearSelect = element("ejercicio");
  const years = [...new Set(Object.values(sources).filter(Array.isArray).flatMap(rows =>
    rows.map(row => String(row.ejercicio ?? /^(\d{4})-/.exec(row.date ?? row.received ?? "")?.[1] ?? ""))))].filter(Boolean).sort().reverse();
  if ([...yearSelect.options].map(item => item.value).join() !== years.join()) {
    const current = yearSelect.value;
    yearSelect.replaceChildren(...years.map(year => new Option(year,year)));
    if (years.includes(current)) yearSelect.value = current;
  }
  const range = selectedRange();
  const select = (section,predicate=()=>true) => (sources[section] ?? []).filter(row => periodMatches(row) && predicate(row));
  const pending = row => ["pendiente","revisar","procesando","error","reintentar"].includes(row.estado);
  const dashboard = element("economia");
  dashboard.replaceChildren();
  function metric(label,section,key,predicate,note, count = false) {
    const entries = select(section,predicate);
    const values = entries.map(row => knownMoney(row[key])).filter(value => value !== null);
    const card = document.createElement("button");
    card.type = "button";
    card.className = "metrica";
    const title = document.createElement("span");
    title.textContent = label;
    const value = document.createElement("strong");
    value.textContent = count && snapshot && range ? String(entries.length) : values.length
      ? eur.format(values.reduce((sum,cents)=>sum+cents,0)/100) : "No disponible";
    const coverage = document.createElement("small");
    coverage.textContent = typeof note === "function" ? note(values.length,entries.length) : note;
    card.append(title,value,coverage);
    card.onclick = () => setView(section,{label,predicate});
    dashboard.append(card);
  }
  const sales = row => knownMoney(row.cash_sales) !== null;
  const cashNote = slots => known => known+" de "+slots+" cajas con ventas registradas";
  for (const [desk,label] of [["bar","Caja bar"],["tienda","Caja tienda"]])
    metric(label,"caja","cash_sales",row => row.desk===desk && sales(row),cashNote(range?.days ?? 0));
  metric("Total de ambas cajas","caja","cash_sales",sales,cashNote((range?.days ?? 0)*2));
  for (const [direction,label] of [["emitida","Facturas emitidas"],["recibida","Facturas recibidas"]])
    metric(label,"facturas","total",row => row.sentido===direction,
      (known,all) => known+" de "+all+" facturas registradas con importe");
  metric("Cobros por tarjeta","tarjetas","amount",undefined,
    known => (range?.months ?? 0) ? known+" liquidaciones del Libro · tras devoluciones" : "El Libro solo recoge totales por periodo");
  const closingNote = known => range?.months ? known+" de "+range.months+" cierres confirmados" : "Disponible por meses cerrados";
  metric("Ingresos","cierres","ingresos",undefined,closingNote);
  metric("Gastos","cierres","gastos",undefined,closingNote);
  metric("Gastos de personal","personal","amount",undefined,
    known => range?.months ? known+" periodos con coste registrado en el Libro" : "El Libro publica costes mensuales");
  metric("Gastos menores del Libro","gastos_menores","amount",undefined,"Solo importes de la columna «Importe a sumar»");
  metric("Cobros por conciliar","pagos_pendientes","amount",row=>row.sentido==="emitida","Saldo según conciliación, por fecha de factura");
  metric("Pagos por conciliar","pagos_pendientes","amount",row=>row.sentido==="recibida","Saldo según conciliación, por fecha de factura");
  metric("Resultado confirmado","cierres","resultado",undefined,closingNote);
  metric("Previsión de IVA","impuestos","cuota_anual",undefined,"Previsión anual · selecciona año completo");
  metric("Facturas pendientes de revisión","envios","total",pending,"Por fecha de factura o recepción",true);

  const chart = element("grafico");
  chart.replaceChildren();
  const year = Number(yearSelect.value);
  const months = Array.from({length:12},(_,i) => {
    const prefix = year+"-"+String(i+1).padStart(2,"0");
    const values = (sources.caja ?? []).filter(row => row.date.startsWith(prefix)).map(row=>knownMoney(row.cash_sales)).filter(x=>x!==null);
    return {month:i,count:values.length,total:values.reduce((sum,x)=>sum+x,0),expected:2*new Date(Date.UTC(year,i+1,0)).getUTCDate()};
  });
  const max = Math.max(1,...months.map(row=>row.total));
  if (!year) { chart.textContent = "Sin datos sincronizados."; return; }
  for (const row of months) {
    const group = document.createElement("div");
    group.className = "fila-grafico";
    const label = new Intl.DateTimeFormat("es-ES",{month:"short",timeZone:"UTC"})
      .format(new Date(Date.UTC(year,row.month,1)));
    group.append(label);
    if (!row.count) group.append("Pendiente");
    else {
      const meter = document.createElement("meter");
      meter.max = max;
      meter.value = row.total;
      meter.setAttribute("aria-label",label+" · "+eur.format(row.total/100));
      const info = document.createElement("span");
      info.append(meter,eur.format(row.total/100)+(row.count < row.expected ? " · parcial" : ""));
      group.append(info);
    }
    chart.append(group);
  }
}

function addDetail(article,title,items,fields) {
  if (!Array.isArray(items) || !items.length) return;
  const detail = document.createElement("details");
  const heading = document.createElement("summary");
  heading.textContent = title;
  detail.append(heading);
  for (const row of items) {
    const p = document.createElement("p");
    p.textContent = Object.entries(fields).filter(([key]) => row[key] != null)
      .map(([key,label]) => label + " " + row[key]).join(" · ") || "Sin detalle disponible";
    detail.append(p);
  }
  article.append(detail);
}

function render() {
  const target = element("resultados");
  target.replaceChildren();
  showEconomy();
  if (!snapshot) {
    target.textContent = "Sin datos sincronizados.";
    return;
  }
  element("publicacion").textContent = "Datos publicados el " + new Date(snapshot.published).toLocaleString("es-ES");
  const needle = element("buscar").value.trim().toLocaleLowerCase("es-ES");
  const selected = snapshot[element("apartado").value];
  if (!Array.isArray(selected)) {
    target.textContent = "Este apartado aún no se ha publicado desde Windows.";
    return;
  }
  const rows = selected.filter(row =>
    (!detail?.predicate || detail.predicate(row)) &&
    (view === "proveedores" || periodMatches(row)) &&
    Object.values(row).some(value => String(value).toLocaleLowerCase("es-ES").includes(needle)));
  for (const row of rows.slice(0, visibleRows)) {
    const article = document.createElement("article");
    for (const [key, value] of Object.entries(row)) {
      if (value == null || !labels[key] || (key === "id" && element("apartado").value !== "envios")) continue;
      const p = document.createElement("p");
      const display = money.has(key) ? eur.format(Number(value)) :
        key === "date" && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value.split("-").reverse().join("/") : value;
      p.textContent = labels[key] + " · " + display;
      article.append(p);
    }
    if (view === "envios") {
      const absent = [["party","Proveedor"],["date","Fecha"],["number","Número"],["total","Importe"]]
        .filter(([key]) => row[key] == null).map(([,label]) => label);
      if (absent.length) {
        const p = document.createElement("p");
        p.textContent = "Sin datos de " + absent.join(", ").toLowerCase();
        article.append(p);
      }
      addDetail(article,"Impuestos",row.taxes,{base:"Base",rate:"IVA %",vat:"Cuota",surcharge:"Recargo"});
      addDetail(article,"Productos y precios",row.lines,{description:"Producto",product:"Producto",
        quantity:"Cantidad",unit_price:"Precio unitario",line_net:"Neto"});
    }
    if (view === "facturas")
      addDetail(article,"Impuestos",row.taxes,{base:"Base",rate:"IVA %",vat:"Cuota",surcharge:"Recargo"});
    if (row.history?.length) {
      const details = document.createElement("details");
      const summary = document.createElement("summary");
      summary.textContent = "Histórico de precios";
      details.append(summary);
      for (const quote of row.history) {
        const p = document.createElement("p");
        p.textContent = quote.date.split("-").reverse().join("/") + " · " +
          eur.format(Number(quote.net)) + " sin IVA · " + eur.format(Number(quote.gross)) + " con IVA";
        details.append(p);
      }
      article.append(details);
    }
    if (/^https:\/\/(drive|docs)\.google\.com\//.test(row.original ?? "")) {
      const link = document.createElement("a");
      link.href = row.original;
      link.textContent = "Abrir original en Drive";
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      article.append(link);
    }
    target.append(article);
  }
  if (rows.length > visibleRows) {
    const more = document.createElement("button");
    more.type = "button";
    more.textContent = "Ver más resultados";
    more.onclick = () => {
      visibleRows += 30;
      render();
      target.children[Math.max(0, visibleRows - 30)]?.scrollIntoView({block: "nearest"});
    };
    target.append(more);
  }
  if (!rows.length) target.textContent = "Sin resultados.";
}

function report(error) { announce(error.message || "No se pudo completar la operación."); }
function guarded(action) { return () => Promise.resolve().then(action).catch(report); }

let pickerLoading;
function loadPicker() {
  if (window.google?.picker) return Promise.resolve();
  pickerLoading ??= new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "https://apis.google.com/js/api.js";
    const failure = () => {
      script.remove();
      reject(Error("No se pudo cargar el selector de Google Drive."));
    };
    script.onerror = failure;
    script.onload = () => window.gapi.load("picker", {callback:resolve, onerror:failure,
      timeout:12000, ontimeout:failure});
    document.head.append(script);
  }).catch(error => {
    pickerLoading = undefined;
    throw error;
  });
  return pickerLoading;
}

function addIntakeAuthorization() {
  const panel = document.createElement("div");
  panel.id = "autorizar-entrada";
  panel.hidden = true;
  const label = document.createElement("label");
  label.textContent = "Clave API del selector de Drive ";
  const key = document.createElement("input");
  key.type = "password";
  key.autocomplete = "off";
  label.append(key);
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = "Autorizar carpeta de entrada";
  panel.append(label, button);
  element("ajustes").append(panel);
  button.onclick = guarded(async () => {
    if (!config || !token || Date.now() >= expires)
      throw Error("Pulsa Conectar con Drive para renovar la sesión y vuelve a autorizar la carpeta.");
    const apiKey = key.value.trim();
    const appId = config.client.match(/^(\d+)-/)?.[1];
    if (!apiKey || !appId) throw Error("Se necesita la clave API y el cliente web del proyecto de Gestión.");
    await loadPicker();
    const picker = window.google.picker;
    const folders = new picker.DocsView(picker.ViewId.FOLDERS)
      .setIncludeFolders(true).setSelectFolderEnabled(true);
    new picker.PickerBuilder().addView(folders).setAppId(appId).setDeveloperKey(apiKey)
      .setOAuthToken(token).setOrigin(location.origin)
      .setCallback(async (result) => {
        if (result.action !== picker.Action.PICKED) return;
        if (result.docs?.length !== 1 || result.docs[0].id !== config.inbox) {
          announce("Selecciona la carpeta Entrada Android configurada. El envío sigue en el teléfono.");
          return;
        }
        try {
          await checkIntakeFolder();
          panel.hidden = true;
          key.value = "";
          await sync();
        } catch (error) {
          report(error);
        }
      }).build().setVisible(true);
  });
}

function privateInvoiceChat(value) {
  const url = new URL(value.trim());
  const chatPath = /^\/(?:g\/g-p-[a-zA-Z0-9-]+\/)?c\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\/?$/i;
  if (url.origin !== "https://chatgpt.com" || url.username || url.password || !chatPath.test(url.pathname))
    throw Error("Pega la dirección del chat privado Entrada de facturas desde la barra del navegador.");
  return url.origin + url.pathname;
}

function privateCompanyProject(value) {
  const url = new URL(value.trim());
  const project = url.pathname.match(/^\/g\/(g-p-[a-zA-Z0-9-]+?)(?:\/(?:project|c\/[0-9a-f-]{36}))?\/?$/i);
  if (url.origin !== "https://chatgpt.com" || url.username || url.password || !project)
    throw Error("Pega la dirección privada del proyecto Mi empresa.");
  return url.origin + "/g/" + project[1] + "/project";
}

async function setupInvoiceChat() {
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = "Fotografiar facturas";
  const settings = document.createElement("details");
  const heading = document.createElement("summary");
  heading.textContent = "Configurar enlace a Entrada de facturas";
  const label = document.createElement("label");
  label.textContent = "Dirección del chat privado";
  const input = document.createElement("input");
  input.type = "url";
  input.autocomplete = "off";
  label.append(input);
  const saveLink = document.createElement("button");
  saveLink.type = "button";
  saveLink.textContent = "Guardar enlace";
  settings.append(heading, label, saveLink);
  element("acciones").append(button);
  element("enlaces").append(settings);
  const company = document.createElement("button");
  company.textContent = "Mi empresa";
  element("acciones").append(company);
  const companyLabel = document.createElement("label");
  companyLabel.textContent = "Dirección del proyecto Mi empresa";
  const companyInput = document.createElement("input");
  companyInput.type = "url";
  companyLabel.append(companyInput);
  const companySave = document.createElement("button");
  companySave.textContent = "Guardar enlace a Mi empresa";
  element("enlaces").append(companyLabel,companySave);
  let project = await storage("app","get","company-project");
  companyInput.value = project ?? "";
  company.onclick = () => {
    if (project) window.location.assign(project);
    else {
      setView("ajustes");
      companyInput.focus();
    }
  };
  companySave.onclick = guarded(async () => {
    project = privateCompanyProject(companyInput.value);
    companyInput.value = project;
    await storage("app","put",project,"company-project");
    announce("Enlace a Mi empresa guardado en este dispositivo.");
  });

  let chat = await storage("app", "get", "invoice-chat");
  input.value = chat ?? "";
  button.onclick = () => {
    if (chat) window.location.assign(chat);
    else {
      setView("ajustes");
      settings.open = true;
      input.focus();
    }
  };
  saveLink.onclick = guarded(async () => {
    const address = privateInvoiceChat(input.value);
    await storage("app", "put", address, "invoice-chat");
    chat = address;
    if (!project && new URL(address).pathname.startsWith("/g/")) {
      project = privateCompanyProject(address);
      await storage("app","put",project,"company-project");
      companyInput.value = project;
    }
    input.value = address;
    settings.open = false;
    announce("Enlace a Entrada de facturas guardado en este dispositivo.");
  });
}

function moveReservedQueue(previous, next) {
  return new Promise((resolve,reject) => {
    const tx = db.transaction(["app","queue"],"readwrite");
    const app = tx.objectStore("app");
    const queue = tx.objectStore("queue");
    const current = app.get("config");
    current.onsuccess = () => {
      if (current.result?.inbox !== previous.inbox) {
        tx.abort();
        return;
      }
      const entries = queue.getAll();
      entries.onsuccess = () => {
        for (const entry of entries.result) {
          const clone = structuredClone(entry);
          for (const item of [clone,...(clone.originals ?? [])]) {
            delete item.driveId;
            delete item.confirmed;
          }
          app.put(entry,"rescue:"+entry.operation);
          queue.put(clone,clone.operation);
        }
        app.put(next,"config");
      };
    };
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? Error("La conexión cambió. Vuelve a abrir Gestión."));
  });
}

async function setupPrivateIntake() {
  const panel = document.createElement("details");
  const heading = document.createElement("summary");
  heading.textContent = "Entrada privada de Android";
  const prepare = document.createElement("button");
  prepare.textContent = "Preparar carpeta privada";
  const activate = document.createElement("button");
  activate.textContent = "Activar al confirmar Windows";
  const result = document.createElement("p");
  result.setAttribute("role","status");
  const rescue = document.createElement("button");
  rescue.textContent = "Recuperar envío pendiente";
  panel.append(heading,prepare,activate,rescue,result);
  element("ajustes").append(panel);
  const show = id => { result.textContent = "Identificador para Windows · " + id; };
  let candidate = await storage("app","get","private-intake");
  if (candidate) show(candidate);
  const checkSession = () => {
    if (!config || !token || Date.now() >= expires || pending)
      throw Error("Conecta con Drive y espera a que termine la sincronización.");
  };
  prepare.onclick = guarded(async () => {
    checkSession();
    prepare.disabled = true;
    try {
      if (!candidate) {
        const response = await drive(DRIVE + "/files/generateIds?count=1");
        if (!response.ok) throw Error("Drive no pudo reservar la carpeta.");
        const id = (await response.json()).ids?.[0];
        if (!ID.test(id ?? "")) throw Error("Identificador de Drive no válido.");
        await storage("app","put",id,"private-intake");
        candidate = id;
      }
      const response = await drive(DRIVE + "/files?fields=id", {
        method:"POST", headers:{"Content-Type":"application/json"},
        body:JSON.stringify({id:candidate,name:"Montecorvaz Gestión - Entrada Android privada",
          mimeType:"application/vnd.google-apps.folder"})
      });
      if (!response.ok && response.status !== 409) throw Error("Drive no pudo crear la carpeta privada.");
      await checkIntakeFolder(candidate);
      show(candidate);
    } finally { prepare.disabled = false; }
  });
  rescue.onclick = guarded(async () => {
    checkSession();
    pending = true;
    try {
      if (!candidate || snapshot?.entrada_privada !== candidate)
        throw Error("Falta la confirmación de Windows. El envío sigue en el teléfono.");
      if (candidate === config.inbox)
        throw Error("La carpeta privada ya está activa. Usa Conectar con Drive.");
      await checkIntakeFolder(candidate);
      const next = {...config,inbox:candidate};
      await moveReservedQueue(config,next);
      config = next;
      element("entrada").value = candidate;
    } finally { pending = false; }
    await sync();
  });
  activate.onclick = guarded(async () => {
    checkSession();
    pending = true;
    try {
      if (!candidate || snapshot?.entrada_privada !== candidate)
        throw Error("Aún falta la confirmación de Windows para esta carpeta. La cola sigue guardada.");
      const queued = await storage("queue","getAll");
      if (candidate !== config.inbox && queued.some(entry =>
          [entry,...(entry.originals ?? [])].some(item => item.driveId || item.confirmed)))
        throw Error("Hay una subida iniciada en la carpeta anterior. La cola se conserva para rescate.");
      await checkIntakeFolder(candidate);
      const next = {...config,inbox:candidate};
      await storage("app","put",next,"config");
      config = next;
      element("entrada").value = candidate;
    } finally { pending = false; }
    await sync();
  });
}

async function setup() {
  addIntakeAuthorization();
  db = await openDb();
  await setupInvoiceChat();
  await setupPrivateIntake();
  const section = element("apartado");
  section.querySelector('option[value="envios"]').textContent = "Bandeja de facturas";
  section.value = "envios";
  for (let month=1; month<=12; month++)
    element("periodo").add(new Option(new Intl.DateTimeFormat("es-ES",{month:"long",timeZone:"UTC"})
      .format(new Date(Date.UTC(2026,month-1,1))),String(month)));
  for (let quarter=1; quarter<=4; quarter++) element("periodo").add(new Option("Trimestre "+quarter,"T"+quarter));
  element("periodo").add(new Option("Día","dia"));
  element("captura").hidden = true;
  element("navegar").onclick = event => {
    const button = event.target.closest("button[data-view]");
    if (button) { element("buscar").value = ""; setView(button.dataset.view); }
  };
  element("alternar-facturas").onclick = () => setView(view === "envios" ? "facturas" : "envios");
  element("buscar").placeholder = "Proveedor, factura, origen o referencia";
  config = await storage("app", "get", "config");
  if (config) {
    element("cliente").value = config.client;
    element("entrada").value = config.inbox;
    element("consulta").value = config.query;
    element("firma").value = config.publicHex;
    const packet = await storage("app", "get", "snapshot");
    if (packet) snapshot = await openPacket(packet).catch(() => null);
  }
  for (const id of ["camara", "archivos"]) element(id).onchange = event => {
    pages.push(...event.target.files);
    event.target.value = "";
    showPages();
  };
  element("guardar").onclick = guarded(save);
  const refreshResults = () => {
    visibleRows = 30;
    render();
  };
  element("ejercicio").onchange = refreshResults;
  element("periodo").onchange = () => {
    element("selector-dia").hidden = element("periodo").value !== "dia";
    refreshResults();
  };
  element("dia").onchange = refreshResults;
  element("buscar").oninput = refreshResults;
  element("apartado").onchange = refreshResults;
  element("configurar").onclick = guarded(async () => {
    const client = element("cliente").value.trim();
    const inbox = element("entrada").value.trim();
    const query = element("consulta").value.trim();
    const secret = element("clave").value.trim();
    const publicHex = element("firma").value.trim();
    if (!/^[\w.-]+\.apps\.googleusercontent\.com$/.test(client) || !ID.test(inbox)
        || !ID.test(query) || inbox === query || !/^[0-9a-f]{64}$/i.test(secret) || !/^[0-9a-f]{64}$/i.test(publicHex))
      throw Error("Revisa el cliente OAuth, las carpetas y la clave de 64 caracteres.");
    if ((await storage("queue", "getAll")).length) throw Error("Envía la cola antes de cambiar la conexión.");
    const key = await crypto.subtle.importKey("raw", fromHex(secret),
                                              "AES-GCM", false, ["encrypt", "decrypt"]);
    const signer = await crypto.subtle.importKey("raw", fromHex(publicHex), "Ed25519", false, ["verify"]);
    const next = {client, inbox, query, key, signer, publicHex};
    await storage("app", "put", next, "config");
    await storage("app", "delete", "snapshot");
    config = next;
    snapshot = undefined;
    expires = 0;
    token = undefined;
    oauth = undefined;
    element("resultados").replaceChildren();
    element("publicacion").textContent = "Aún no hay datos sincronizados.";
    element("clave").value = "";
    navigator.storage?.persist?.().catch(() => {});
    announce("Conexión guardada. Pulsa Conectar con Drive.");
  });
  const button = element("enviar");
  element("ajustes").append(button);
  const refresh = document.createElement("button");
  refresh.type = "button";
  refresh.textContent = "Actualizar datos";
  element("acciones").append(refresh);
  button.onclick = refresh.onclick = () => {
    if (!config) return announce("Configura primero Google Drive en Ajustes.");
    if (!navigator.onLine) return showOffline();
    if (Date.now() < expires) return sync().catch(report);
    if (!window.google?.accounts?.oauth2) {
      loadGoogle();
      return announce("Cargando la conexión con Google. Vuelve a pulsar.");
    }
    oauth ??= google.accounts.oauth2.initTokenClient({client_id:config.client,
      scope:"https://www.googleapis.com/auth/drive.file", include_granted_scopes:false, callback:result => {
        if (!result.access_token) return announce("Google no concedió acceso a Drive.");
        token = result.access_token;
        expires = Date.now() + (Number(result.expires_in) - 30) * 1000;
        sync().catch(report);
      }, error_callback:() => announce("No se completó el inicio de sesión de Google.")});
    oauth.requestAccessToken({prompt:""});
  };
  function showOffline() {
    announce("Sin conexión. Se conservan los últimos datos recibidos y los documentos guardados.");
  }
  const refreshWhileOpen = guarded(async () => {
    if (document.visibilityState !== "visible" || !config) return;
    if (!navigator.onLine) return showOffline();
    if (!token || Date.now() >= expires) {
      announce("Pulsa Actualizar datos para conectar con Drive.");
      return;
    }
    await sync();
  });
  window.addEventListener("online", refreshWhileOpen);
  window.addEventListener("offline", showOffline);
  document.addEventListener("visibilitychange", refreshWhileOpen);
  window.setInterval(refreshWhileOpen, 60_000);
  render();
  await queueCount();
  await refreshWhileOpen();
}

function loadGoogle() {
  if (!navigator.onLine || document.getElementById("google-auth")) return;
  const script = document.createElement("script");
  script.id = "google-auth";
  script.src = "https://accounts.google.com/gsi/client";
  script.onerror = () => script.remove();
  document.head.append(script);
}

if (!window.isSecureContext) announce("Abre la aplicación por HTTPS.");
else {
  navigator.serviceWorker?.register("./sw.js").catch(report);
  setup().catch(report);
  loadGoogle();
}
