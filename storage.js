const Storage = {
    _key: 'autocare_data',

    _defaults() {
        return { cars: [], services: [], reminders: [], fuelLogs: [], odometerLogs: [], trash: [], snoozes: [] };
    },

    _withDefaults(raw) {
        if (!raw) return this._defaults();
        const data = JSON.parse(raw);
        if (!data.fuelLogs) data.fuelLogs = [];
        if (!data.odometerLogs) data.odometerLogs = [];
        if (!data.trash) data.trash = [];
        if (!data.snoozes) data.snoozes = [];
        return data;
    },

    // A private copy, for anything that is going to change it and save.
    getAll() {
        return this._withDefaults(localStorage.getItem(this._key));
    },

    // The read path. One screen asks for the records several hundred times, and
    // parsing the whole database each time was most of what drawing a page cost.
    // Compared against the stored text rather than cleared on save, so a write from
    // anywhere else is still seen. Callers get their own arrays but share the rows,
    // so nothing may write to a row that came from here; writers use getAll().
    _readRaw: null,

    _readData: null,

    _read() {
        const raw = localStorage.getItem(this._key);
        if (raw !== this._readRaw || !this._readData) {
            this._readRaw = raw;
            this._readData = this._withDefaults(raw);
        }
        return this._readData;
    },

    // Today on the owner's calendar. toISOString() is UTC, which in Saudi Arabia is
    // still yesterday until 3 AM: forms offered the wrong date and a reading dated
    // today was refused as being in the future.
    dateStr(d) {
        const x = d || new Date();
        const p = n => String(n).padStart(2, '0');
        return x.getFullYear() + '-' + p(x.getMonth() + 1) + '-' + p(x.getDate());
    },

    today() { return this.dateStr(); },

    save(data) {
        localStorage.setItem(this._key, JSON.stringify(data));
        // Stamp every change so the backup nudge knows there is something new to save
        localStorage.setItem('autocare_lastChange', new Date().toISOString());
    },

    // ── Backup tracking ──
    markBackedUp() { localStorage.setItem('autocare_lastBackup', new Date().toISOString()); },

    getBackupStatus() {
        const lastBackup = localStorage.getItem('autocare_lastBackup');
        const lastChange = localStorage.getItem('autocare_lastChange');
        const days = d => Math.floor((Date.now() - new Date(d)) / 86400000);
        const hasData = this.getCars().length > 0;
        if (!hasData) return { needed: false, never: !lastBackup, lastBackup, daysSinceBackup: null };
        if (!lastBackup) return { needed: true, never: true, lastBackup: null, daysSinceBackup: null, unsavedChanges: true };
        const daysSinceBackup = days(lastBackup);
        const unsavedChanges = lastChange ? new Date(lastChange) > new Date(lastBackup) : false;
        // A receipt photo exists on this phone and nowhere else until it is backed
        // up, so one added since the last backup does not wait thirty days.
        const receiptAt = localStorage.getItem('autocare_lastReceipt');
        const newReceipt = !!receiptAt && new Date(receiptAt) > new Date(lastBackup);
        return { needed: newReceipt || (unsavedChanges && daysSinceBackup >= 30), never: false, lastBackup, daysSinceBackup, unsavedChanges, newReceipt };
    },

    markReceiptAdded() { localStorage.setItem('autocare_lastReceipt', new Date().toISOString()); },

    // ── Trash (30-day undo for deletes) ──
    TRASH_DAYS: 30,

    _toTrash(kind, arrayKey, id, extras) {
        const data = this.getAll();
        const idx = data[arrayKey].findIndex(x => x.id === id);
        if (idx === -1) return;
        const [record] = data[arrayKey].splice(idx, 1);
        data.trash.push({
            id: 'tr_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
            kind, arrayKey, record,
            extras: extras || null,
            deletedAt: new Date().toISOString()
        });
        this.save(data);
    },

    getTrash() {
        this.purgeTrash();
        return this.getAll().trash.slice().sort((a, b) => new Date(b.deletedAt) - new Date(a.deletedAt));
    },

    // Deleted service records still inside the retention window, newest first.
    // A plain read: drawing a screen must not write, and getTrash purges as it goes.
    getDeletedServices(carId) {
        const cutoff = Date.now() - this.TRASH_DAYS * 86400000;
        return this._read().trash
            .filter(x => x.kind === 'service' && x.record && x.record.carId === carId && new Date(x.deletedAt).getTime() >= cutoff)
            .sort((a, b) => new Date(b.deletedAt) - new Date(a.deletedAt));
    },

    // Drop anything past the retention window
    purgeTrash() {
        const data = this.getAll();
        const cutoff = Date.now() - this.TRASH_DAYS * 86400000;
        const kept = data.trash.filter(t => new Date(t.deletedAt).getTime() >= cutoff);
        if (kept.length !== data.trash.length) { data.trash = kept; this.save(data); }
    },

    restoreFromTrash(trashId) {
        const data = this.getAll();
        const idx = data.trash.findIndex(t => t.id === trashId);
        if (idx === -1) return false;
        const [entry] = data.trash.splice(idx, 1);
        data[entry.arrayKey].push(entry.record);
        // A deleted car takes its history with it, so put that back too
        if (entry.extras) {
            Object.entries(entry.extras).forEach(([key, rows]) => {
                if (Array.isArray(rows) && Array.isArray(data[key])) data[key].push(...rows);
            });
        }
        this.save(data);
        if (entry.kind === 'service') this._syncOdometer(entry.record.carId, entry.record.mileage, entry.record.date);
        return true;
    },

    // Every bill still referenced by a live OR trashed service (so restores keep photos)
    getAllReferencedBills() {
        const data = this.getAll();
        const out = [];
        data.services.forEach(s => (s.bills || []).forEach(b => out.push(b)));
        data.trash.forEach(t => {
            if (t.record && t.record.bills) t.record.bills.forEach(b => out.push(b));
            if (t.extras && t.extras.services) t.extras.services.forEach(s => (s.bills || []).forEach(b => out.push(b)));
        });
        return out;
    },

    // ── Duplicate detection ──
    // Same car, same service type, same date and same odometer is almost always a
    // double-tap rather than two genuine jobs.
    findDuplicateService(candidate, ignoreId) {
        return this.getServices(candidate.carId).find(s =>
            s.id !== ignoreId &&
            s.type === candidate.type &&
            s.date === candidate.date &&
            String(s.mileage || '') === String(candidate.mileage || '')
        ) || null;
    },

    // --- Cars ---
    getCars() { return this._read().cars.slice(); },

    addCar(car) {
        const data = this.getAll();
        car.id = Date.now().toString();
        data.cars.push(car);
        this.save(data);
        return car;
    },

    updateCar(id, updates) {
        const data = this.getAll();
        const idx = data.cars.findIndex(c => c.id === id);
        if (idx !== -1) { data.cars[idx] = { ...data.cars[idx], ...updates }; this.save(data); }
        return data.cars[idx];
    },

    // --- Services ---
    getServices(carId) {
        const services = this._read().services;
        if (carId && carId !== 'all') return services.filter(s => s.carId === carId);
        return services.slice();
    },

    addService(service) {
        // A service dated in the future resets its own schedule from a date that
        // has not happened, pushing the next one out by a full interval.
        const today = this.today();
        if (service && service.date && service.date > today) service.date = today;
        const data = this.getAll();
        service.id = Date.now().toString() + Math.random().toString(36).substr(2, 4);
        data.services.push(service);
        this.save(data);
        this._syncOdometer(service.carId, service.mileage, service.date);
        return service;
    },

    updateService(id, updates) {
        const data = this.getAll();
        const idx = data.services.findIndex(s => s.id === id);
        if (idx === -1) return;
        const was = data.services[idx];
        data.services[idx] = { ...was, ...updates };
        this.save(data);
        const now = data.services[idx];
        if (String(was.mileage || '') !== String(now.mileage || '')) {
            this._readingGone(was.carId, was.mileage);
            this._syncOdometer(now.carId, now.mileage, now.date);
        }
    },

    deleteService(id) {
        const was = this.getServices().find(s => s.id === id);
        this._toTrash('service', 'services', id);
        if (was) this._readingGone(was.carId, was.mileage);
    },

    // --- Reminders ---
    getReminders(carId) {
        const reminders = this._read().reminders;
        if (carId && carId !== 'all') return reminders.filter(r => r.carId === carId);
        return reminders.slice();
    },

    addReminder(reminder) {
        const data = this.getAll();
        reminder.id = Date.now().toString() + Math.random().toString(36).substr(2, 4);
        data.reminders.push(reminder);
        this.save(data);
        return reminder;
    },

    updateReminder(id, updates) {
        const data = this.getAll();
        const idx = data.reminders.findIndex(r => r.id === id);
        if (idx !== -1) { data.reminders[idx] = { ...data.reminders[idx], ...updates }; this.save(data); }
    },

    // The app replacing its own reminder is not the owner deleting something, so it
    // stays out of Recently Deleted, where a dozen of them were burying real entries.
    dropReminder(id) {
        const data = this.getAll();
        data.reminders = data.reminders.filter(r => r.id !== id);
        this.save(data);
    },

    // --- Fuel Logs ---
    getFuelLogs(carId) {
        const logs = this._read().fuelLogs;
        if (carId && carId !== 'all') return logs.filter(f => f.carId === carId);
        return logs.slice();
    },

    // Keep the car's odometer current using the latest reading from any log/service
    _syncOdometer(carId, reading, date) {
        const km = parseInt(reading);
        if (!km || !carId) return;
        const data = this.getAll();
        const idx = data.cars.findIndex(c => c.id === carId);
        if (idx !== -1 && km > (parseInt(data.cars[idx].mileage) || 0)) {
            data.cars[idx].mileage = km.toString();
            data.cars[idx].mileageDate = date || this.today();
            this.save(data);
        }
    },

    // --- Odometer readings ---
    logOdometer(carId, km, date) {
        const reading = parseInt(km);
        if (!reading || !carId) return null;
        // A reading dated in the future would become the car's current mileage and
        // drag every projection with it. Nobody can read tomorrow's odometer.
        const when = date || this.today();
        if (when > this.today()) return null;
        const data = this.getAll();
        const entry = {
            id: Date.now().toString() + Math.random().toString(36).substr(2, 4),
            carId,
            km: reading,
            date: when
        };
        data.odometerLogs.push(entry);
        this.save(data);
        this._syncOdometer(carId, reading, entry.date);
        return entry;
    },

    getOdometerLogs(carId) {
        const logs = this._read().odometerLogs;
        if (carId && carId !== 'all') return logs.filter(o => o.carId === carId);
        return logs.slice();
    },

    // Returns the reading that was removed, so the delete can be taken back
    deleteOdometerLog(id) {
        const data = this.getAll();
        const gone = data.odometerLogs.find(o => o.id === id) || null;
        data.odometerLogs = data.odometerLogs.filter(o => o.id !== id);
        this.save(data);
        if (gone) this._readingGone(gone.carId, gone.km);
        return gone;
    },

    // The car keeps the highest reading it was ever given, so a mistyped one stayed
    // the car's mileage after the reading itself was corrected or deleted, and went
    // on dragging every estimate with it. When the reading that set the car's
    // mileage goes, the car falls back to the highest one still held.
    _readingGone(carId, km) {
        const was = parseInt(km) || 0;
        if (!was || !carId) return;
        const data = this.getAll();
        const car = data.cars.find(c => c.id === carId);
        if (!car || (parseInt(car.mileage) || 0) !== was) return;
        const left = this.getOdometerReadings(carId);
        if (!left.length) return;
        const top = left.reduce((a, b) => (b.km >= a.km ? b : a));
        if (top.km === was) return;
        car.mileage = String(top.km);
        car.mileageDate = top.date;
        this.save(data);
    },

    // Every known odometer reading for a car (manual, service, fuel), oldest first.
    // Each one names the record it came from, so a wrong one can be found again.
    getOdometerReadings(carId) {
        const out = [];
        this.getOdometerLogs(carId).forEach(o => out.push({ km: o.km, date: o.date, source: 'manual', id: o.id }));
        this.getServices(carId).forEach(s => { const m = parseInt(s.mileage) || 0; if (m > 0 && s.date) out.push({ km: m, date: s.date, source: 'service', id: s.id, type: s.type }); });
        this.getFuelLogs(carId).forEach(f => { const m = parseInt(f.odometer) || 0; if (m > 0 && f.date) out.push({ km: m, date: f.date, source: 'fuel', id: f.id }); });
        return out.sort((a, b) => new Date(a.date) - new Date(b.date) || a.km - b.km);
    },

    // The odometer on a given day, for a record that was saved without a reading.
    // Exact when anything was read that day. Otherwise it is worked out from the
    // readings either side, and only when one of them is close enough to mean
    // something: `estimated` says which. Null before the first reading ever taken,
    // or when the nearest one is too far away to say. Nothing here is stored, so an
    // estimate can never be mistaken for a reading, and it improves by itself as
    // readings are added around it.
    KM_NEAR_DAYS: 45,

    kmOn(carId, date, ignoreId) {
        if (!carId || !date) return null;
        const all = this.getOdometerReadings(carId).filter(r => r.id !== ignoreId);
        const same = all.filter(r => r.date === date);
        if (same.length) return { km: same[same.length - 1].km, estimated: false };
        const days = (a, b) => (new Date(b) - new Date(a)) / 86400000;
        const before = all.filter(r => r.date < date).pop();
        const after = all.find(r => r.date > date);
        if (!before) return null;
        const since = days(before.date, date);
        if (after) {
            if (after.km < before.km || Math.min(since, days(date, after.date)) > this.KM_NEAR_DAYS) return null;
            return { km: Math.round(before.km + (after.km - before.km) * since / days(before.date, after.date)), estimated: true };
        }
        const rate = this.getDailyKmRate(carId);
        if (!rate || since > this.KM_NEAR_DAYS) return null;
        return { km: Math.round(before.km + rate * since), estimated: true };
    },

    // Readings that cannot all be true: an odometer never runs backwards. Each
    // entry is a reading and the later, lower ones that contradict it. One too-high
    // reading contradicts everything after it, so it is named once rather than once
    // per later reading; with a single pair there is no telling which of the two is
    // wrong, and both are handed back. A few km the wrong way round is a reading
    // typed from memory the next morning, not a mistake worth raising.
    CONFLICT_KM: 100,

    getReadingConflicts(carId) {
        const all = this.getOdometerReadings(carId);
        const out = [];
        let top = null;
        all.forEach(r => {
            if (top && r.date > top.date && r.km < top.km - this.CONFLICT_KM) {
                let entry = out.find(c => c.high === top);
                if (!entry) out.push(entry = { high: top, lower: [] });
                entry.lower.push(r);
            } else if (!top || r.km >= top.km) top = r;
        });
        return out;
    },

    // The most recent confirmed reading (what the user actually saw on the dash)
    getLastReading(car) {
        const readings = this.getOdometerReadings(car.id);
        if (readings.length) {
            const last = readings[readings.length - 1];
            const carKm = parseInt(car.mileage) || 0;
            // car.mileage may be newer if it was typed directly on the car record
            if (carKm > last.km) return { km: carKm, date: car.mileageDate || last.date, source: 'car' };
            return last;
        }
        const carKm = parseInt(car.mileage) || 0;
        if (carKm > 0) return { km: carKm, date: car.mileageDate || null, source: 'car' };
        return null;
    },

    // How recent a stretch counts as "how you drive now", and how much of it is
    // needed before that stretch is trusted over the lifetime figure.
    RECENT_WINDOW_DAYS: 120,

    RECENT_MIN_SPAN_DAYS: 21,

    RECENT_MIN_KM: 500,

    _rateBetween(a, b) {
        const days = (new Date(b.date) - new Date(a.date)) / 86400000;
        const km = b.km - a.km;
        if (days < 1 || km <= 0) return null;
        return km / days;
    },

    // Average km/day. Prefers how the car is being driven *now* over its lifetime
    // average, because the lifetime figure is what every due date is projected
    // against and it lags badly when driving picks up: this car's own readings gave
    // 93 km/day across fifteen months while the last five weeks ran at 121, which
    // put every km-based date about 30% late.
    //
    // A recent window is only trusted when it is long enough and far enough to mean
    // something; otherwise the full span still answers, so a single fresh reading
    // can never swing the estimate.
    getDailyKmRate(carId, opts) {
        const readings = this.getOdometerReadings(carId);
        if (readings.length < 2) return null;
        const full = this._rateBetween(readings[0], readings[readings.length - 1]);
        if (opts && opts.lifetime) return full;

        const last = readings[readings.length - 1];
        const cutoff = new Date(last.date);
        cutoff.setDate(cutoff.getDate() - this.RECENT_WINDOW_DAYS);
        const window = readings.filter(r => new Date(r.date) >= cutoff);
        if (window.length >= 2) {
            const a = window[0];
            const spanDays = (new Date(last.date) - new Date(a.date)) / 86400000;
            const spanKm = last.km - a.km;
            if (spanDays >= this.RECENT_MIN_SPAN_DAYS && spanKm >= this.RECENT_MIN_KM) {
                const recent = this._rateBetween(a, last);
                if (recent) return recent;
            }
        }
        return full;
    },

    // Estimated odometer *right now*: last confirmed reading projected forward
    // at the car's average daily rate. This is what keeps km-based reminders
    // counting down between manual updates.
    getProjectedMileage(car) {
        const last = this.getLastReading(car);
        if (!last) return { km: 0, estimated: false, daysSince: 0, rate: null, lastKm: 0, lastDate: null };
        const rate = this.getDailyKmRate(car.id);
        const daysSince = last.date ? Math.max(0, Math.floor((new Date() - new Date(last.date)) / 86400000)) : 0;
        if (!rate || daysSince < 1) {
            return { km: last.km, estimated: false, daysSince, rate, lastKm: last.km, lastDate: last.date };
        }
        return {
            km: Math.round(last.km + rate * daysSince),
            estimated: true,
            daysSince, rate,
            lastKm: last.km,
            lastDate: last.date
        };
    },

    // Highest known odometer, projected to today — used by all due-date logic
    getEffectiveMileage(car) {
        return this.getProjectedMileage(car).km;
    },

    // --- Bills ---
    // A service may carry several bills (parts from one shop, labour from another).
    // When bills exist they are the source of truth for cost; otherwise the
    // manually typed cost is used, so "no bill, just the price" keeps working.
    getServiceCost(service) {
        if (!service) return 0;
        const bills = service.bills || [];
        if (bills.length) return bills.reduce((sum, b) => sum + (parseFloat(b.amount) || 0), 0);
        return parseFloat(service.cost) || 0;
    },

    // An accident repair is a one-off, not wear: its parts still count for the
    // schedule, but its cost stays out of every running figure (spend totals,
    // cost per km, averages, the forecast) or one crash would
    // distort them for years. getServiceCost stays the bills' value; when
    // insurance paid, what it cost the owner is 0.
    getOwnCost(service) {
        return service && service.insurancePaid ? 0 : this.getServiceCost(service);
    },

    getRunningCost(service) {
        return service && service.accident ? 0 : this.getServiceCost(service);
    },

    getBills(carId) {
        const out = [];
        this.getServices(carId).forEach(s => {
            (s.bills || []).forEach(b => out.push({ ...b, serviceId: s.id, serviceType: s.type, carId: s.carId, serviceDate: s.date }));
        });
        return out;
    },

    // Warranty on a purchased part: months and/or km, due on whichever ends first.
    // km uses the projected odometer, so it stays accurate between manual updates.
    getWarrantyStatus(bill, car) {
        if (!bill) return null;
        const months = parseInt(bill.warrantyMonths) || 0;
        const km = parseInt(bill.warrantyKm) || 0;
        if (!months && !km) return null;

        const today = new Date();
        const T = (str, vars) => (typeof I18N !== 'undefined' ? I18N.t(str, vars) : str);
        let daysRemaining = null, expiryDate = null;
        if (months && bill.date) {
            const exp = new Date(bill.date);
            exp.setMonth(exp.getMonth() + months);
            expiryDate = exp.toISOString().split('T')[0];
            daysRemaining = Math.ceil((exp - today) / 86400000);
        }

        let kmRemaining = null, endKm = null;
        const startKm = parseInt(bill.startKm) || 0;
        if (km && startKm && car) {
            endKm = startKm + km;
            kmRemaining = endKm - this.getEffectiveMileage(car);
        }

        const expired = (daysRemaining !== null && daysRemaining <= 0) || (kmRemaining !== null && kmRemaining <= 0);
        const expiring = !expired && (
            (daysRemaining !== null && daysRemaining <= 60) ||
            (kmRemaining !== null && kmRemaining <= 2000)
        );

        // A km-only warranty needs the odometer reading from the day it was bought.
        // Without it there is nothing to measure against, so say so rather than guess.
        if (daysRemaining === null && kmRemaining === null) {
            return {
                status: 'unknown',
                detail: T('Add the odometer reading for this service to track it'),
                daysRemaining: null, kmRemaining: null, expiryDate: null, endKm: null, months, km
            };
        }

        // Describe by whichever limit is closest to running out
        let detail;
        const dRatio = daysRemaining !== null && months ? daysRemaining / (months * 30.44) : Infinity;
        const kRatio = kmRemaining !== null && km ? kmRemaining / km : Infinity;
        if (expired) {
            detail = T('Expired');
        } else if (kmRemaining !== null && kRatio < dRatio) {
            detail = T('{km} km left', { km: kmRemaining.toLocaleString() });
        } else if (daysRemaining !== null) {
            detail = daysRemaining <= 60 ? T('{n} days left', { n: daysRemaining }) : T('{n} months left', { n: Math.round(daysRemaining / 30) });
        } else {
            detail = T('{km} km left', { km: kmRemaining.toLocaleString() });
        }

        return {
            status: expired ? 'expired' : expiring ? 'expiring' : 'active',
            detail, daysRemaining, kmRemaining, expiryDate, endKm, months, km
        };
    },

    // Every bill that still carries a live warranty, soonest to lapse first
    getActiveWarranties(carId) {
        const cars = this.getCars();
        const out = [];
        this.getBills(carId).forEach(b => {
            const car = cars.find(c => c.id === b.carId);
            const w = this.getWarrantyStatus(b, car);
            if (w && w.status !== 'expired') out.push({ bill: b, car, warranty: w });
        });
        return out.sort((a, b) => {
            const rank = x => {
                const d = x.warranty.daysRemaining, k = x.warranty.kmRemaining;
                const dScore = d !== null ? d : Infinity;
                const kScore = k !== null ? k / 50 : Infinity;   // ~50 km/day so km compares to days
                return Math.min(dScore, kScore);
            };
            return rank(a) - rank(b);
        });
    },

    getServiceExpenses(carId) {
        return this.getServices(carId).reduce((sum, s) => sum + this.getRunningCost(s), 0);
    },

    getFuelExpenses(carId) {
        return this.getFuelLogs(carId).reduce((sum, f) => sum + (parseFloat(f.totalCost) || 0), 0);
    },

    // Soonest first, by whichever limit runs out first. Sorting on the date alone
    // put a job 300 km away behind one three weeks off.
    getUpcomingReminders(carId) {
        const cars = this.getCars();
        return this.getReminders(carId)
            .filter(r => !r.completed)
            .map(r => ({ r, d: this.getReminderStatus(r, cars.find(c => c.id === r.carId)).effDays }))
            .sort((a, b) => (a.d === null ? Infinity : a.d) - (b.d === null ? Infinity : b.d))
            .map(x => x.r);
    },

    // Average historical cost for a service type (used to estimate upcoming spend)
    getAverageServiceCost(type, carId) {
        const matches = this.getServices(carId).filter(s => s.type === type && this.getRunningCost(s) > 0);
        if (!matches.length) return null;
        return matches.reduce((s, x) => s + this.getRunningCost(x), 0) / matches.length;
    },

    // Fallback estimates (SAR) when no personal history exists yet
    _defaultCost: {
        'Oil Change': 180, 'Tire Rotation': 60, 'Brake Inspection': 120, 'Air Filter': 90,
        'Transmission': 450, 'Coolant Flush': 200, 'Battery': 350, 'Spark Plugs': 280,
        'Alignment': 150, 'Registration Renewal': 300, 'Insurance Renewal': 1200, 'Inspection': 150, 'Other': 200
    },

    estimateServiceCost(type, carId) {
        return this.getAverageServiceCost(type, carId) || this._defaultCost[type] || 200;
    },

    // Projected spend over the next `months`: combines scheduled maintenance that is
    // overdue/due within the horizon (whichever-first engine) plus any manual reminders.
    getCostForecast(carId, months = 6) {
        const now = new Date();
        const horizon = new Date(now);
        horizon.setMonth(horizon.getMonth() + months);
        const horizonDays = (horizon - now) / 86400000;
        const cars = this.getCars().filter(c => carId === 'all' || c.id === carId);
        const recTypes = Recommendations.ALL_TYPES;
        const seen = new Set();
        const items = [];

        cars.forEach(c => {
            recTypes.forEach(type => {
                const st = Recommendations.getMaintenanceStatus(c, type);
                if (!st || st.status === 'unknown') return;   // no record, so no date to forecast from
                if (st.rec.withOil) return;                   // done during the oil change, not billed
                // Whichever comes first, as everywhere else. Reading the time limit
                // alone left out everything due by distance on a car doing 125 km a day.
                const firstIn = Math.max(0, st.dueDays);
                if (firstIn > horizonDays) return;
                // A short interval comes round more than once in six months
                const kmDays = st.rate > 0 ? st.rec.km / st.rate : Infinity;
                const every = Math.min(kmDays, (st.rec.months || 12) * 30.44);
                const times = 1 + Math.floor((horizonDays - firstIn) / every);
                seen.add(c.id + '|' + type);
                items.push({ type, carId: c.id, dueDate: st.dueDate, times, est: this.estimateServiceCost(type, c.id) * times });
            });
            // manual reminders not already covered by the schedule
            this.getUpcomingReminders(c.id).forEach(r => {
                if (r.autoCreated) return;
                if (seen.has(c.id + '|' + r.type)) return;
                if (new Date(r.dueDate) > horizon) return;
                items.push({ type: r.type, carId: c.id, dueDate: r.dueDate, est: this.estimateServiceCost(r.type, c.id) });
            });
        });

        const total = items.reduce((s, i) => s + i.est, 0);
        return { items, total, months };
    },

    // Total cost of ownership per km (lifetime spend / km driven since first record)
    // Distance covered by the records we hold, used as the divisor for every
    // per-km figure. Null when there is not enough history to divide by.
    getTrackedKm(carId) {
        // "all" is a real selector value, not a car id. Looking it up returned
        // undefined, so every per-km figure silently fell back to zero whenever no
        // single car was chosen — which is the default with one car.
        if (!carId || carId === 'all') {
            const spans = this.getCars().map(c => this.getTrackedKm(c.id)).filter(v => v > 0);
            if (!spans.length) return null;
            return spans.reduce((a, b) => a + b, 0);
        }
        const car = this.getCars().find(c => c.id === carId);
        if (!car) return null;
        const readings = this.getOdometerReadings(carId).map(r => r.km).filter(m => m > 0);
        if (!readings.length) return null;
        const span = this.getEffectiveMileage(car) - Math.min(...readings);
        return span > 0 ? span : null;
    },

    // Running cost split into its parts. Fuel is almost always the larger half,
    // and it is estimated rather than logged — see Features.getFuelEstimateFor —
    // so the two are kept separate and labelled rather than silently summed.
    getCostBreakdown(carId) {
        const span = this.getTrackedKm(carId);
        if (!span) return null;
        const maintenance = this.getServiceExpenses(carId) + this.getFuelExpenses(carId);
        // The estimate needs a car to read a driving rate from; across "all" use the
        // first, since the consumption setting is per-owner rather than per-car.
        const rateCar = (!carId || carId === 'all') ? (this.getCars()[0] || {}).id : carId;
        const est = (typeof Features !== 'undefined') ? Features.getFuelEstimateFor(rateCar, span) : null;
        const fuel = est ? est.cost : 0;
        return {
            km: span,
            maintenance, fuel,
            total: maintenance + fuel,
            maintPerKm: maintenance / span,
            fuelPerKm: fuel / span,
            totalPerKm: (maintenance + fuel) / span,
            fuelEstimated: !!est
        };
    },

    // ── Reminder status ──
    // Reminders carry both a due date and a due odometer. Judging them on the date
    // alone made a reminder disagree with the maintenance schedule: one already
    // past its km target could still count as 789 days away.
    getReminderStatus(reminder, car) {
        const today = new Date();
        let daysRemaining = null;
        if (reminder.dueDate) daysRemaining = Math.ceil((new Date(reminder.dueDate) - today) / 86400000);

        let kmRemaining = null, kmDays = null;
        const dueKm = parseInt(reminder.dueMileage) || 0;
        if (dueKm && car) {
            kmRemaining = dueKm - this.getEffectiveMileage(car);
            const rate = this.getDailyKmRate(car.id);
            if (rate && rate > 0) kmDays = Math.round(kmRemaining / rate);
        }

        // Due today is not overdue yet
        const overdue = (daysRemaining !== null && daysRemaining < 0) ||
                        (kmRemaining !== null && kmRemaining <= 0);
        const horizons = [daysRemaining, kmDays].filter(v => v !== null);
        const effDays = horizons.length ? Math.min(...horizons) : null;
        const soon = !overdue && effDays !== null && effDays <= 7;

        return {
            status: reminder.completed ? 'done' : overdue ? 'overdue' : soon ? 'soon' : 'ok',
            daysRemaining, kmRemaining, effDays
        };
    },

    // Insurance, registration and the inspection each keep a reminder that follows
    // the date on the car, which is what a notification is raised from.
    DOC_REMINDERS: [
        { field: 'insuranceExpiry',    type: 'Insurance Renewal' },
        { field: 'registrationExpiry', type: 'Registration Renewal' },
        { field: 'fahesExpiry',        type: 'Inspection' }
    ],

    syncDocumentReminders(carId) {
        const data = this.getAll();
        const car = data.cars.find(c => c.id === carId);
        if (!car) return;
        let changed = false;
        this.DOC_REMINDERS.forEach(({ field, type }) => {
            const due = car[field];
            const existing = data.reminders.find(r => r.carId === carId && r.type === type && r.autoDoc);
            if (!due) {
                if (existing && !existing.completed) {
                    data.reminders = data.reminders.filter(r => r !== existing);
                    changed = true;
                }
                return;
            }
            if (existing) {
                if (existing.dueDate !== due) { existing.dueDate = due; existing.completed = false; changed = true; }
            } else {
                data.reminders.push({
                    id: Date.now().toString() + Math.random().toString(36).substr(2, 4),
                    carId, type, dueDate: due, dueMileage: '',
                    notes: 'Auto: from the date on your car record',
                    completed: false, autoCreated: true, autoDoc: true
                });
                changed = true;
            }
        });
        if (changed) this.save(data);
    },

    // Tyres get their own logic rather than joining the generic schedule, because
    // they are judged three ways at once: distance on the set, age of the rubber
    // (which hardens in heat regardless of tread), and the tread itself. Keeping
    // one authority here avoids the two-sources-of-truth problem — a logged
    // "Tires" service and the tyre record are merged, latest wins.
    TYRE_KM_LIFE: 50000,
    TYRE_AGE_REPLACE: 6,
    TYRE_AGE_WARN: 5,

    getTyreStatus(car) {
        if (!car) return null;
        const rec = car.tires || {};
        const svc = this.getServices(car.id)
            .filter(s => s.type === 'Tires' && s.date && !s.checkOnly)
            .sort((a, b) => new Date(b.date) - new Date(a.date))[0];

        let fittedDate = rec.installedDate || null;
        let fittedKm = parseInt(rec.installedMileage) || 0;
        // A logged replacement is newer than whatever the tyre record says
        if (svc && (!fittedDate || new Date(svc.date) > new Date(fittedDate))) {
            fittedDate = svc.date;
            fittedKm = parseInt(svc.mileage) || fittedKm;
        }

        const age = this.getTyreAge(car);
        if (!fittedDate && !fittedKm && !age) return null;

        const climate = (typeof Features !== 'undefined') ? Features.getClimateMultiplier() : 1;
        const kmLife = Math.round(this.TYRE_KM_LIFE * climate);
        const currentKm = this.getEffectiveMileage(car);
        const kmOnSet = fittedKm > 0 ? Math.max(0, currentKm - fittedKm) : null;
        const kmLeft = kmOnSet === null ? null : kmLife - kmOnSet;

        // whichever runs out first, distance or rubber age
        let status = 'ok', reason = null;
        if (kmLeft !== null && kmLeft <= 0) { status = 'replace'; reason = 'km'; }
        else if (age && age.status === 'replace') { status = 'replace'; reason = 'age'; }
        else if (kmLeft !== null && kmLeft <= kmLife * 0.15) { status = 'soon'; reason = 'km'; }
        else if (age && age.status === 'ageing') { status = 'soon'; reason = 'age'; }

        const T = (str, vars) => (typeof I18N !== 'undefined' ? I18N.t(str, vars) : str);
        let detail;
        if (reason === 'age') detail = T('{y} years old', { y: age.years });
        else if (kmOnSet !== null) {
            detail = kmLeft <= 0 ? T('{km} km past the usual life', { km: Math.abs(kmLeft).toLocaleString() })
                                 : T('{km} km on this set', { km: kmOnSet.toLocaleString() });
        } else detail = age ? T('{y} years old', { y: age.years }) : '';

        // how long the remaining distance actually lasts at this car's rate
        const rate = this.getDailyKmRate(car.id);
        const daysLeft = (kmLeft !== null && kmLeft > 0 && rate > 0) ? Math.round(kmLeft / rate) : null;

        return { status, reason, detail, kmOnSet, kmLeft, kmLife, daysLeft, fittedDate, fittedKm,
                 ageYears: age ? age.years : null, brand: rec.brand || '', size: rec.size || '' };
    },

    getTyreAge(car) {
        const t = car && car.tires;
        const made = t && (t.manufactureDate || '');
        if (!made) return null;
        const d = new Date(made + (made.length === 7 ? '-01' : ''));
        if (isNaN(d)) return null;
        const years = (Date.now() - d) / (365.25 * 86400000);
        return {
            years: Math.round(years * 10) / 10,
            madeOn: made,
            status: years >= this.TYRE_AGE_REPLACE ? 'replace' : years >= this.TYRE_AGE_WARN ? 'ageing' : 'ok'
        };
    },
};
