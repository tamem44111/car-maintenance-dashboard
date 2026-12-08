// ═══════════════════════════════════════════
// FEATURES.JS — what every screen shares that is neither a record nor a schedule:
// backup and restore, saving a visit, the documents, the calendar file,
// notifications, and the fuel estimate.
//
// Nothing here draws anything. Each function answers with data, and the screen
// that asked (next/next.js, next/forms.js) decides how to say it.
// ═══════════════════════════════════════════

const Features = {

    // ── Backup and restore ──
    // Everything that makes the app behave as configured must ride along: the
    // records, custom intervals, the settings that change how intervals are
    // calculated, and every receipt image (which lives in IndexedDB, not here).
    SETTING_KEYS: { climate: 'autocare_climate', mechanics: 'autocare_mechanics', theme: 'autocare_theme', lang: 'autocare_lang', fuel: 'autocare_fuel' },

    collectSettings() {
        const raw = k => localStorage.getItem(k);
        return {
            climate: raw(this.SETTING_KEYS.climate) || 'normal',
            mechanics: JSON.parse(raw(this.SETTING_KEYS.mechanics) || '[]'),
            theme: raw(this.SETTING_KEYS.theme) || 'light',
            lang: raw(this.SETTING_KEYS.lang) || 'en',
            fuel: this.getFuelSettings()
        };
    },

    applySettings(settings) {
        if (!settings) return 0;
        let n = 0;
        if (settings.climate) { localStorage.setItem(this.SETTING_KEYS.climate, settings.climate); n++; }
        if (Array.isArray(settings.mechanics)) { localStorage.setItem(this.SETTING_KEYS.mechanics, JSON.stringify(settings.mechanics)); n++; }
        // kept in backups for older files; the app itself follows the phone's light and dark
        if (settings.theme) { localStorage.setItem(this.SETTING_KEYS.theme, settings.theme); n++; }
        if (settings.fuel) { localStorage.setItem(this.SETTING_KEYS.fuel, JSON.stringify(settings.fuel)); n++; }
        if (settings.lang && typeof I18N !== 'undefined') {
            I18N.set(settings.lang);
            I18N.translateDOM();
            n++;
        }
        return n;
    },

    // Builds the backup and hands it to the phone. Resolves to what went into it,
    // or to null when the owner backed out of the share sheet: backing out is a
    // decision, not a backup. Rejects when the file could not be built.
    exportData() {
        const data = Storage.getAll();
        const custom = localStorage.getItem('autocare_custom_recs');
        // Include photos for trashed records too, so restoring one keeps its receipt
        const ids = [...new Set(Storage.getAllReferencedBills().flatMap(b => Photos.idsFor(b)))];
        return Promise.all(ids.map(id => Photos.get(id).then(d => [id, d]).catch(() => [id, null])))
            .then(pairs => {
                const photos = {};
                let missing = 0;
                pairs.forEach(([id, d]) => { if (d) photos[id] = d; else missing++; });
                const json = JSON.stringify({
                    formatVersion: 2,
                    exportedAt: new Date().toISOString(),
                    ...data,
                    customRecs: custom ? JSON.parse(custom) : {},
                    settings: this.collectSettings(),
                    photos
                }, null, 2);
                return this._deliverFile(json, `autocare-backup-${Storage.today()}.json`, 'application/json', 'AutoCare backup').then(how => {
                    if (!how) return null;
                    Storage.markBackedUp();
                    return { how, mb: (json.length / 1048576).toFixed(1), cars: data.cars.length,
                        services: data.services.length, photos: Object.keys(photos).length, missing };
                });
            });
    },

    // A download inside an installed iOS PWA lands somewhere the owner will never
    // find again, which is how a backup ends up never being taken. The system share
    // sheet reaches Files, iCloud Drive or a message to yourself in one tap, so try
    // that first. Falls back to a download when sharing is unavailable, or when the
    // tap's user activation has expired while the receipt photos were being read.
    // Resolves to 'share' | 'download', or null if the owner cancelled.
    _deliverFile(json, name, mime, title) {
        const download = () => {
            const url = URL.createObjectURL(new Blob([json], { type: mime }));
            const a = document.createElement('a');
            a.href = url;
            a.download = name;
            a.click();
            // Revoking straight away cancels the download in some browsers
            setTimeout(() => URL.revokeObjectURL(url), 2000);
            return 'download';
        };
        let file = null;
        try { file = new File([json], name, { type: mime }); } catch (e) { file = null; }
        const canShare = !!(file && navigator.canShare && navigator.canShare({ files: [file] }) && navigator.share);
        if (!canShare) return Promise.resolve(download());
        return navigator.share({ files: [file], title })
            .then(() => 'share')
            .catch(err => (err && err.name === 'AbortError') ? null : download());
    },

    // Reads a backup file and says what is in it, so the owner can choose what to
    // do with it. Several backups look alike in Files, and picking an older one
    // must not be silent: `older` is true when this phone holds newer records.
    // Rejects with a message that is ready to show.
    readBackup(file) {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = e => {
                let data = null;
                try { data = JSON.parse(e.target.result); }
                catch (err) { return reject(new Error(t('That file is not readable.'))); }
                if (!data || !Array.isArray(data.cars) || !Array.isArray(data.services) || !Array.isArray(data.reminders)) {
                    return reject(new Error(t('That does not look like an AutoCare backup.')));
                }
                const newest = list => (list || []).map(s => s.date).filter(Boolean).sort().pop() || '';
                const inFile = newest(data.services), onPhone = newest(Storage.getServices('all'));
                // A file with no car (Rafeeq's odometer reading, say) can only be added:
                // replacing with it would leave this phone with nothing.
                const addOnly = data.cars.length === 0;
                resolve({ data, inFile, onPhone, older: !addOnly && !!onPhone && inFile < onPhone, addOnly });
            };
            reader.onerror = () => reject(new Error(t('Could not read that file.')));
            reader.readAsText(file);
        });
    },

    // 'replace' makes this phone match the file: records, intervals and settings.
    // 'merge' keeps everything here and adds only what the phone does not have; it
    // never overrides, so an interval or a setting this phone already has stays.
    // Resolves once the receipt photos have landed, with what was brought in.
    applyImport(data, mode) {
        if (mode !== 'merge' && !(Array.isArray(data.cars) && data.cars.length)) {
            return Promise.reject(new Error(t('This file has no car in it, so it cannot replace what is on this phone.')));
        }
        let settings = 'kept';
        let readings = Array.isArray(data.odometerLogs) ? data.odometerLogs.length : 0;
        if (mode === 'merge') {
            const existing = Storage.getAll();
            const added = {};
            const mergeBy = (key) => {
                added[key] = 0;
                if (!Array.isArray(data[key])) return;
                if (!Array.isArray(existing[key])) existing[key] = [];
                const seen = new Set(existing[key].map(x => x.id));
                data[key].forEach(x => { if (!seen.has(x.id)) { existing[key].push(x); seen.add(x.id); added[key]++; } });
            };
            ['cars', 'services', 'reminders', 'fuelLogs', 'odometerLogs', 'trash', 'snoozes'].forEach(mergeBy);
            readings = added.odometerLogs;
            Storage.save(existing);
            if (data.customRecs) {
                const mine = Recommendations.getCustom();
                Object.entries(data.customRecs).forEach(([carId, recs]) => { mine[carId] = { ...recs, ...(mine[carId] || {}) }; });
                localStorage.setItem('autocare_custom_recs', JSON.stringify(mine));
            }
        } else {
            Storage.save({
                cars: data.cars, services: data.services, reminders: data.reminders,
                fuelLogs: data.fuelLogs || [], odometerLogs: data.odometerLogs || [], trash: data.trash || [],
                snoozes: data.snoozes || []
            });
            if (data.customRecs) localStorage.setItem('autocare_custom_recs', JSON.stringify(data.customRecs));
            settings = this.applySettings(data.settings) ? 'restored' : 'none';
        }
        const entries = Object.entries(data.photos || {});
        return Promise.all(entries.map(([id, d]) => d ? Photos.put(id, d).then(() => true).catch(() => false) : Promise.resolve(false)))
            .then(results => {
                const ok = results.filter(Boolean).length;
                if (mode !== 'merge') {
                    // The phone now matches a file that exists, so there is nothing to nag about
                    Storage.markBackedUp();
                    this.cleanupPhotos();
                }
                return { cars: Storage.getCars().length, services: Storage.getServices('all').length,
                    photos: ok, failed: results.length - ok, settings, readings };
            });
    },

    // The kinds a bill can be. Data keys, shown through t().
    BILL_KINDS: ['Parts', 'Labour', 'Other'],

    // ══════════════════════════════════════════
    // One way to save logged work. Every form ends here, so a record means the same
    // thing whichever sheet wrote it.
    // ══════════════════════════════════════════

    // A logged inspection is the authority on when the certificate expires, so it
    // updates the car's Fahes date. A failure means a re-test is owed, not a
    // year of cover, so that instead becomes a reminder.
    applyInspection(carId, insp, serviceDate) {
        if (!insp || !insp.inspectionResult) return;
        const car = Storage.getCars().find(c => c.id === carId);
        if (!car) return;

        if (insp.inspectionResult === 'fail') {
            const retest = new Date(serviceDate || new Date());
            retest.setDate(retest.getDate() + 30);
            const due = retest.toISOString().split('T')[0];
            const existing = Storage.getReminders(carId)
                .find(r => r.type === 'Inspection' && r.retest && !r.completed);
            if (existing) Storage.updateReminder(existing.id, { dueDate: due });
            else Storage.addReminder({
                carId, type: 'Inspection', dueDate: due, dueMileage: '',
                notes: 'Re-test after a failed inspection',
                completed: false, autoCreated: true, retest: true
            });
            return;
        }

        if (insp.inspectionExpiry) {
            Storage.updateCar(carId, { fahesExpiry: insp.inspectionExpiry });
            Storage.syncDocumentReminders(carId);
            // a pass clears any outstanding re-test
            Storage.getReminders(carId)
                .filter(r => r.type === 'Inspection' && r.retest && !r.completed)
                .forEach(r => Storage.updateReminder(r.id, { completed: true }));
        }
    },

    // `interval` is the km figure picked for this oil ('5000', '7000', '10000'), or
    // null when none was picked: a custom interval the three choices don't cover. Keep it.
    oilFollowUp(data, interval, ignoreId) {
        if(!Recommendations.isNewest(data.carId,'Oil Change',data.date,ignoreId)) return;
        if(interval) data.oilInterval=String(interval);
        const car=data.carId?Storage.getCars().find(c=>c.id===data.carId):null;
        // The oil you use is a property of how you run the car, not of one past
        // service — so it becomes this car's Oil Change interval, which the whole
        // schedule already respects. Before this the choice fed only the Reminders
        // page while every other screen kept using Ford's figure, so switching
        // 7,000 to 5,000 appeared to do nothing at all.
        if(car&&interval){
            const mfr=Recommendations.getForService(car.make,car.model,'Oil Change');
            const lbl={'5000':'Regular','7000':'Semi-synthetic','10000':'Full synthetic'};
            Recommendations.saveCustom(data.carId,'Oil Change',parseInt(interval),
                (mfr&&mfr.months)||6,t('Your oil choice: {label}',{label:t(lbl[interval]||'Regular')}));
        }
        // Saved without a reading, the reminder still exists; the schedule works out
        // its distance from the readings around that day (syncAutoReminders).
        if(car){
            const rec=Recommendations.getEffective(car,'Oil Change');
            const base=parseInt(data.mileage)||0;
            const next=base?base+rec.km:0;
            Storage.getReminders(data.carId).filter(r=>r.type==='Oil Change'&&!r.completed&&r.autoCreated).forEach(r=>Storage.dropReminder(r.id));
            // The time limit, like every other reminder. The km limit is its own field;
            // an estimate of when that will be reached belongs on screen, not in a
            // date that later reads as a deadline.
            const due=new Date(data.date); due.setMonth(due.getMonth()+(rec.months||6));
            Storage.addReminder({carId:data.carId,type:'Oil Change',dueDate:due.toISOString().split('T')[0],dueMileage:next?next.toString():'',notes:next?`Auto: next oil change at ${next.toLocaleString()} km`:'Auto: next oil change',completed:false,autoCreated:true});
        }
    },

    // An old record must not rewrite today's certificate: it is not the newest
    // inspection, or it ran out before the one the car holds now.
    inspectionFollowUp(carId, insp, date, ignoreId) {
        if (!insp || !insp.inspectionResult) return;
        const held = (Storage.getCars().find(c => c.id === carId) || {}).fahesExpiry;
        const stale = !Recommendations.isNewest(carId, 'Periodic Inspection', date, ignoreId || null)
            || (insp.inspectionExpiry && held && held > insp.inspectionExpiry);
        if (!stale) this.applyInspection(carId, insp, date);
    },

    // Saves one trip to the workshop: one record per job, each with its own cost.
    // visit = { carId, date, mileage, notes, accident, insurancePaid, shop, photoIds,
    //           jobs: [{ type, cost, checkOnly, padThickness, oilInterval, insp,
    //                    warrantyMonths, warrantyKm }] }
    logVisit(visit) {
        const car = Storage.getCars().find(c => c.id === visit.carId);
        if (!car || !visit.jobs || !visit.jobs.length) return [];
        // Logging a timing belt tells us the engine is belt-driven, which is what
        // the schedule needs in order to stop ignoring it.
        if (visit.jobs.some(j => j.type === 'Timing Belt') && !car.timingType) Storage.updateCar(car.id, { timingType: 'belt' });
        const photoIds = visit.photoIds || [];
        const mileage = String(visit.mileage || '');
        const anyPriced = visit.jobs.some(j => parseFloat(j.cost) > 0);
        const ids = visit.jobs.map((j, i) => {
            const amount = parseFloat(j.cost) > 0 ? String(j.cost) : '';
            // A receipt or a shop name turns the cost into a bill. One photographed
            // invoice covers every job it priced, so each of them points at it; with
            // nothing priced, the first job keeps the receipt.
            const holdsReceipt = photoIds.length > 0 && (amount !== '' || (!anyPriced && i === 0));
            // A warranty is kept on a bill too, so a part with one gets a bill
            const warranty = { warrantyMonths: String(j.warrantyMonths || ''), warrantyKm: String(j.warrantyKm || '') };
            const covered = !!(warranty.warrantyMonths || warranty.warrantyKm);
            const bills = ((amount && visit.shop) || holdsReceipt || covered) ? [{
                id: 'bl_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
                kind: 'Other', label: '', vendor: visit.shop || '',
                photoIds: holdsReceipt ? photoIds.slice() : [],
                amount, ...warranty, startKm: mileage, date: visit.date
            }] : [];
            const data = {
                carId: car.id, type: j.type, date: visit.date, mileage,
                notes: i === 0 ? (visit.notes || '') : '',
                padThickness: j.padThickness || '', checkOnly: !!j.checkOnly,
                accident: !!visit.accident, insurancePaid: !!(visit.accident && visit.insurancePaid),
                cost: amount, bills,
                ...(Recommendations.isInspectionType(j.type) ? (j.insp || {}) : {})
            };
            if (!data.checkOnly) {
                if (j.type === 'Oil Change') this.oilFollowUp(data, j.oilInterval || null);
                else Recommendations.createReminderFromService(car, j.type, mileage, data.date);
            }
            const saved = Storage.addService(data);
            if (Recommendations.isInspectionType(j.type)) this.inspectionFollowUp(car.id, data, data.date, null);
            return saved.id;
        });
        if (photoIds.length) Storage.markReceiptAdded();
        this.cleanupPhotos();
        return ids;
    },

    // Saves changes to one record. `data` is the whole record as it should now read.
    updateJob(id, data, oilInterval) {
        const car = Storage.getCars().find(c => c.id === data.carId);
        if (!data.checkOnly) {
            if (data.type === 'Oil Change') this.oilFollowUp(data, oilInterval || null, id);
            else if (car) Recommendations.createReminderFromService(car, data.type, data.mileage, data.date, id);
        }
        Storage.updateService(id, data);
        if (Recommendations.isInspectionType(data.type)) this.inspectionFollowUp(data.carId, data, data.date, id);
        this.cleanupPhotos();
    },

    // Drop receipt photos no bill references any more. Trashed services still count
    // as referencing theirs, so restoring a deleted service keeps its receipts.
    cleanupPhotos() {
        if (typeof Photos === 'undefined') return;
        Photos.keys().then(keys => {
            const used = new Set(Storage.getAllReferencedBills().flatMap(b => Photos.idsFor(b)));
            keys.forEach(k => { if (!used.has(k)) Photos.remove(k).catch(() => {}); });
        }).catch(() => {});
    },

    // ── Documents ──
    // The certificate runs a standard year from the day of the test. Centres are a
    // short list for now.
    INSPECTION_MONTHS: 12,
    INSPECTION_CENTRES: ['Dammam Centre', 'Khobar Centre'],

    certificateExpiry(fromDate) {
        const d = new Date(fromDate || Date.now());
        if (isNaN(d)) return '';
        d.setMonth(d.getMonth() + this.INSPECTION_MONTHS);
        return d.toISOString().split('T')[0];
    },

    DOCS: [
        { key: 'insuranceExpiry',    label: 'Insurance' },
        { key: 'registrationExpiry', label: 'Registration' },
        { key: 'fahesExpiry',        label: 'Periodic Inspection' }
    ],

    docStatus(car, key) {
        const date = car[key];
        if (!date) return { state: 'missing', days: null };
        const days = Math.ceil((new Date(date) - new Date()) / 86400000);
        return { state: days < 0 ? 'expired' : days <= 30 ? 'soon' : 'valid', days, date };
    },

    // ── Calendar ──
    // The app can only raise a notification while it is open, and a date that
    // matters is exactly the one that passes while it is closed. A calendar file
    // puts the same dates in the phone's own calendar, which alerts by itself.
    // Documents have a fixed day. A job's day is today's estimate and moves with
    // the driving, so its entry says so; adding the file again brings the entries
    // up to date instead of doubling them, because each keeps the same identity.
    calendarEvents(car, nameOf) {
        const job = nameOf || (type => t(type));
        const today = Storage.today();
        const name = [car.make, car.model].filter(Boolean).join(' ');
        const out = [];
        this.DOCS.forEach(d => {
            const date = car[d.key];
            if (!date || date < today) return;
            out.push({
                uid: `autocare-${car.id}-${d.key}`, date, alarms: [30, 7, 0],
                title: t('{doc} expires ({car})', { doc: t(d.label), car: name }),
                note: t('From AutoCare. Renew it before this day.')
            });
        });
        Recommendations.ALL_TYPES.forEach(type => {
            const st = Recommendations.getMaintenanceStatus(car, type);
            if (!st || st.status === 'unknown' || !st.dueDate || st.dueDate < today) return;
            out.push({
                uid: `autocare-${car.id}-${type.replace(/\s+/g, '-')}`, date: st.dueDate, alarms: [7, 0],
                title: t('{job} due ({car})', { job: job(type), car: name }),
                note: t('Estimated by AutoCare on {d} from how you drive. Open the app for the current date.', { d: today })
            });
        });
        return out.sort((a, b) => a.date.localeCompare(b.date));
    },

    buildCalendar(car, nameOf) {
        const esc = v => String(v).replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
        const day = iso => iso.replace(/-/g, '');
        const next = iso => { const d = new Date(iso); d.setUTCDate(d.getUTCDate() + 1); return d.toISOString().slice(0, 10); };
        const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '');
        const seq = Math.floor(Date.now() / 60000) % 2000000000;
        // an all-day entry starts at midnight, so "N days before, at nine in the morning"
        const at = n => (n === 0 ? 'PT9H' : `-P${n - 1}DT15H`);
        const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//AutoCare//AutoCare//EN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH'];
        this.calendarEvents(car, nameOf).forEach(e => {
            lines.push('BEGIN:VEVENT', `UID:${e.uid}@autocare`, `DTSTAMP:${stamp}`, `SEQUENCE:${seq}`,
                `DTSTART;VALUE=DATE:${day(e.date)}`, `DTEND;VALUE=DATE:${day(next(e.date))}`,
                `SUMMARY:${esc(e.title)}`, `DESCRIPTION:${esc(e.note)}`, 'TRANSP:TRANSPARENT');
            e.alarms.forEach(n => lines.push('BEGIN:VALARM', 'ACTION:DISPLAY', `DESCRIPTION:${esc(e.title)}`, `TRIGGER:${at(n)}`, 'END:VALARM'));
            lines.push('END:VEVENT');
        });
        lines.push('END:VCALENDAR');
        // A line is at most 75 bytes; a longer one continues on the next, after a space.
        // Counted in bytes, and never cut inside a character: Arabic takes two each.
        const size = ch => (ch.codePointAt(0) < 0x80 ? 1 : ch.codePointAt(0) < 0x800 ? 2 : ch.codePointAt(0) < 0x10000 ? 3 : 4);
        const fold = line => {
            let out = '', used = 0;
            for (const ch of line) {
                if (used + size(ch) > 73) { out += '\r\n '; used = 1; }
                out += ch; used += size(ch);
            }
            return out;
        };
        return lines.map(fold).join('\r\n') + '\r\n';
    },

    // Resolves to 'share' | 'download', or null if the owner backed out
    shareCalendar(car, nameOf) {
        return this._deliverFile(this.buildCalendar(car, nameOf), 'autocare.ics', 'text/calendar', 'AutoCare');
    },

    // ── Notifications ──
    // Runs while Home is drawn, so it must never throw: Safari outside the installed
    // app has no Notification at all, and the error stopped the rest of the page drawing.
    // Once a day, because Home redraws constantly and each draw used to fire again.
    scheduleNotifications() {
        if (typeof Notification === 'undefined' || !Notification || Notification.permission !== 'granted') return;
        const today = Storage.today();
        if (localStorage.getItem('autocare_notified') === today) return;
        const cars = Storage.getCars();
        const due = Storage.getUpcomingReminders('all').filter(r => {
            const st = Storage.getReminderStatus(r, cars.find(c => c.id === r.carId)).status;
            return st === 'overdue' || st === 'soon';
        });
        if (!due.length) return;
        localStorage.setItem('autocare_notified', today);
        this._notify(t('AutoCare Reminder'), [...new Set(due.map(r => I18N.t(r.type)))].join(', '));
    },

    // iPhones only show notifications through the service worker
    _notify(title, body) {
        if (!('serviceWorker' in navigator)) return;
        navigator.serviceWorker.ready
            .then(reg => reg.showNotification(title, { body, icon: './icon-192.png', badge: './icon-192.png' }))
            .catch(() => {});
    },

    // ── Fuel estimate ──────────────────────────────────────────────────────
    // Fuel is by far the largest running cost, and tank-by-tank logging never
    // happens in practice. So it is estimated from one setting instead, in
    // whichever form the owner can actually answer:
    //   'consumption' — L/100km and price per litre, scales with distance driven
    //   'monthly'     — one spend figure, divided across the period
    //   'off'         — no estimate; cost-per-km stays maintenance only
    // The setting is in SETTING_KEYS, so it rides along in backups. Leaving it
    // out would understate every cost figure after a restore, exactly as
    // omitting the climate multiplier once silently lengthened every interval.
    FUEL_KEY: 'autocare_fuel',
    FUEL_DEFAULTS: { mode: 'off', lp100: '', price: '2.33', monthly: '' },

    getFuelSettings() {
        try {
            const raw = localStorage.getItem(this.FUEL_KEY);
            return raw ? { ...this.FUEL_DEFAULTS, ...JSON.parse(raw) } : { ...this.FUEL_DEFAULTS };
        } catch (e) { return { ...this.FUEL_DEFAULTS }; }
    },

    saveFuelSettings(next) {
        localStorage.setItem(this.FUEL_KEY, JSON.stringify({ ...this.getFuelSettings(), ...next }));
    },

    // Estimated fuel cost over a given distance. Returns null when switched off
    // or not configured, so callers can tell "no estimate" from "zero".
    getFuelEstimateFor(carId, km) {
        const f = this.getFuelSettings();
        if (!km || km <= 0) return null;
        if (f.mode === 'consumption') {
            const lp100 = parseFloat(f.lp100), price = parseFloat(f.price);
            if (!(lp100 > 0) || !(price > 0)) return null;
            const litres = km * lp100 / 100;
            return { cost: litres * price, litres, lp100, source: 'consumption' };
        }
        if (f.mode === 'monthly') {
            const monthly = parseFloat(f.monthly);
            if (!(monthly > 0)) return null;
            const rate = Storage.getDailyKmRate(carId);
            if (!rate || rate <= 0) return null;
            const days = km / rate;
            const cost = monthly * (days / 30.44);
            const price = parseFloat(f.price) || 0;
            // Work the consumption back out so a mistyped figure is visible
            const litres = price > 0 ? cost / price : null;
            return { cost, litres, lp100: litres ? litres / km * 100 : null, source: 'monthly' };
        }
        return null;
    },

    // A Taurus 3.5 outside this band means the number is probably wrong.
    PLAUSIBLE_LP100: [4, 25],
    fuelSanity(lp100) {
        if (!(lp100 > 0)) return null;
        const [lo, hi] = this.PLAUSIBLE_LP100;
        if (lp100 < lo) return { ok: false, why: t('That is unusually low for a petrol car — check the figure.') };
        if (lp100 > hi) return { ok: false, why: t('That is unusually high — check the figure.') };
        return { ok: true };
    },

    // ── Climate ──
    // Severe mode shortens the maker's intervals by a fifth
    getClimateMultiplier() {
        const climate = localStorage.getItem('autocare_climate') || 'normal';
        return climate === 'severe' ? 0.8 : 1.0;
    },
};

