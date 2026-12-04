require("./instrumentation");
const { trace, isSpanContextValid } = require("@opentelemetry/api");
const express = require("express");
const cors = require("cors");
const crypto = require("crypto");
const path = require("path");
const client = require("prom-client");
const { Pool } = require("pg");
require("dotenv").config();

const app = express();
const PORT = Number(process.env.PORT || 3000);
const INSTANCE = process.env.API_INSTANCE || "local";
const DEMO_OTP = process.env.DEMO_OTP || "123456";
const publicDirectory = path.join(__dirname, "../public");

const pool = new Pool({
  host: process.env.POSTGRES_HOST || "localhost",
  port: Number(process.env.POSTGRES_PORT || 5432),
  database: process.env.POSTGRES_DB || "railrange",
  user: process.env.POSTGRES_USER || "railrange",
  password: process.env.POSTGRES_PASSWORD || "railrange_dev_only",
  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 5000
});

app.use(cors());
app.use(express.json({ limit: "100kb" }));

// --------------------------------------------------
// CONFIGURABLE DEMO FARES
// --------------------------------------------------

const FARE = {
  base: Number(process.env.BASE_FARE || 5),
  perKm: Number(process.env.PER_KM || 1),
  minimum: Number(process.env.MINIMUM_FARE || 5),
  rounding: Number(process.env.FARE_ROUNDING || 5),
  firstClassMultiplier: Number(process.env.FIRST_CLASS_MULTIPLIER || 2),
  returnMultiplier: Number(process.env.RETURN_MULTIPLIER || 2)
};

// --------------------------------------------------
// MUMBAI LOCAL STATION DATA
// Approximate demo distances, not official railway fares.
// --------------------------------------------------

const corridors = [
  {
    id: "CENTRAL",
    name: "Central Line",
    stations: [
      ["CSMT", 0], ["Masjid", 1.2], ["Sandhurst Road", 2.3],
      ["Byculla", 4.1], ["Chinchpokli", 5.2], ["Curry Road", 6.1],
      ["Parel", 7.2], ["Dadar", 8.5], ["Matunga", 10],
      ["Sion", 11.5], ["Kurla", 13.5], ["Vidyavihar", 15],
      ["Ghatkopar", 16.5], ["Vikhroli", 20], ["Kanjurmarg", 22],
      ["Bhandup", 24], ["Nahur", 26], ["Mulund", 28],
      ["Thane", 32], ["Kalwa", 35], ["Mumbra", 40],
      ["Diva", 45], ["Dombivli", 50], ["Thakurli", 53],
      ["Kalyan", 56]
    ]
  },
  {
    id: "WESTERN",
    name: "Western Line",
    stations: [
      ["Churchgate", 0], ["Marine Lines", 1.5], ["Charni Road", 3],
      ["Grant Road", 4.5], ["Mumbai Central", 6], ["Mahalaxmi", 7.5],
      ["Lower Parel", 9], ["Prabhadevi", 10.5], ["Dadar", 12],
      ["Matunga Road", 13.5], ["Mahim", 15], ["Bandra", 17],
      ["Khar Road", 19], ["Santacruz", 21], ["Vile Parle", 23],
      ["Andheri", 25], ["Jogeshwari", 28], ["Goregaon", 31],
      ["Malad", 34], ["Kandivali", 37], ["Borivali", 40],
      ["Dahisar", 44], ["Mira Road", 48], ["Bhayandar", 52],
      ["Naigaon", 57], ["Vasai Road", 62], ["Nalasopara", 67],
      ["Virar", 72]
    ]
  },
  {
    id: "HARBOUR",
    name: "Harbour Line",
    stations: [
      ["CSMT", 0], ["Masjid", 1.2], ["Sandhurst Road", 2.3],
      ["Dockyard Road", 3.8], ["Reay Road", 5], ["Cotton Green", 6.2],
      ["Sewri", 7.5], ["Wadala Road", 9], ["GTB Nagar", 11],
      ["Chunabhatti", 13], ["Kurla", 15], ["Tilak Nagar", 17],
      ["Chembur", 19], ["Govandi", 21], ["Mankhurd", 23],
      ["Vashi", 29], ["Sanpada", 31], ["Juinagar", 34],
      ["Nerul", 37], ["Seawoods", 39], ["CBD Belapur", 43],
      ["Kharghar", 47], ["Mansarovar", 50], ["Khandeshwar", 53],
      ["Panvel", 56]
    ]
  }
];

const stations = [];
const stationMap = new Map();

for (const line of corridors) {
  line.stations.forEach(([name, km], index) => {
    const station = {
      id: `${line.id}-${index}`,
      name,
      km,
      lineId: line.id,
      lineName: line.name
    };

    stations.push(station);
    stationMap.set(station.id, station);
  });
}

// --------------------------------------------------
// PROMETHEUS METRICS
// --------------------------------------------------

const register = new client.Registry();

register.setDefaultLabels({
  application: "rail-range",
  instance: INSTANCE
});

client.collectDefaultMetrics({ register });

const requestsMetric = new client.Counter({
  name: "rail_range_requests_total",
  help: "Total API requests handled by this instance",
  labelNames: ["method", "route", "status", "instance"],
  registers: [register]
});

const backendMetric = new client.Counter({
  name: "rail_range_backend_requests_total",
  help: "Requests handled by each actual backend instance",
  labelNames: ["instance"],
  registers: [register]
});

const bookingMetric = new client.Counter({
  name: "rail_range_bookings_total",
  help: "Bookings created by this instance",
  registers: [register]
});

const paymentMetric = new client.Counter({
  name: "rail_range_payments_total",
  help: "Payment results handled by this instance",
  labelNames: ["status"],
  registers: [register]
});

const durationMetric = new client.Histogram({
  name: "rail_range_request_duration_seconds",
  help: "API request duration in seconds",
  labelNames: ["method", "route", "instance"],
  buckets: [0.01, 0.05, 0.1, 0.3, 0.5, 1, 2, 5],
  registers: [register]
});

// --------------------------------------------------
// TRACE ID AND REQUEST MONITORING
// --------------------------------------------------

app.use((req, res, next) => {
  const start = Date.now();

const activeSpan = trace.getActiveSpan();
const spanContext = activeSpan?.spanContext();

req.otelTraceId =
  spanContext && isSpanContextValid(spanContext)
    ? spanContext.traceId
    : null;

req.traceId = req.get("X-Request-ID") || crypto.randomUUID();

res.setHeader("X-Trace-ID", req.traceId);

if (req.otelTraceId) {
  res.setHeader("X-OTel-Trace-ID", req.otelTraceId);
}

  if (req.path.startsWith("/api/")) {
    req.worker = INSTANCE;
    res.setHeader("X-Load-Balancer-Worker", INSTANCE);
    backendMetric.labels(INSTANCE).inc();
  }

  res.on("finish", () => {
    if (!req.path.startsWith("/api/")) return;

    const route = req.route?.path || req.path;
    const duration = (Date.now() - start) / 1000;

    requestsMetric.labels(
      req.method,
      route,
      String(res.statusCode),
      INSTANCE
    ).inc();

    durationMetric.labels(
      req.method,
      route,
      INSTANCE
    ).observe(duration);

    console.log(JSON.stringify({
      timestamp: new Date().toISOString(),
      traceId: req.traceId,
      otelTraceId: req.otelTraceId || null,
      instance: INSTANCE,
      method: req.method,
      path: req.originalUrl,
      status: res.statusCode,
      durationMs: Date.now() - start
    }));
  });

  next();
});

// --------------------------------------------------
// HELPERS
// --------------------------------------------------

function asyncRoute(handler) {
  return (req, res, next) => {
    Promise.resolve(handler(req, res, next)).catch(next);
  };
}

function calculateFare(distance, travelClass, journeyType) {
  const multiplier = travelClass === "FIRST"
    ? FARE.firstClassMultiplier
    : 1;

  const raw = Math.max(
    FARE.minimum,
    FARE.base + distance * FARE.perKm
  );

  const round = value =>
    Math.ceil(value / FARE.rounding) * FARE.rounding;

  const oneWayFare = round(raw * multiplier);

  const totalFare = journeyType === "RETURN"
    ? oneWayFare * FARE.returnMultiplier
    : oneWayFare;

  return {
    distanceKm: Number(distance.toFixed(1)),
    baseFare: FARE.base,
    perKmRate: FARE.perKm,
    classMultiplier: multiplier,
    oneWayFare,
    totalFare,
    currency: "INR"
  };
}

function getRoute(sourceId, destinationId) {
  const source = stationMap.get(sourceId);
  const destination = stationMap.get(destinationId);

  if (!source || !destination) {
    return { error: "Select valid source and destination stations." };
  }

  if (sourceId === destinationId) {
    return { error: "Source and destination cannot be the same." };
  }

  if (source.lineId !== destination.lineId) {
    return {
      error: "Please select stations on the same line for this demo."
    };
  }

  const line = corridors.find(item => item.id === source.lineId);
  const sourceIndex = Number(source.id.split("-").pop());
  const destinationIndex = Number(destination.id.split("-").pop());

  const low = Math.min(sourceIndex, destinationIndex);
  const high = Math.max(sourceIndex, destinationIndex);

  return {
    source,
    destination,
    lineName: line.name,
    distance: Math.abs(source.km - destination.km),
    routeStations: line.stations
      .slice(low, high + 1)
      .map(item => item[0])
  };
}

function iso(value) {
  return value ? new Date(value).toISOString() : null;
}

function safeBooking(row) {
  return {
    bookingId: row.booking_id,
    passengerNames: row.passenger_names,
    passengerCount: row.passenger_names.length,
    source: row.source,
    destination: row.destination,
    lineName: row.line_name,
    routeStations: row.route_stations,
    distanceKm: Number(row.distance_km),
    travelClass: row.travel_class,
    journeyType: row.journey_type,
    fare: Number(row.fare),
    status: row.status,
    paymentId: row.payment_id || null,
    createdAt: iso(row.created_at),
    cancelledAt: iso(row.cancelled_at)
  };
}

function safePayment(row) {
  return {
    paymentId: row.payment_id,
    bookingId: row.booking_id,
    amount: Number(row.amount),
    paymentMethod: row.payment_method,
    status: row.status,
    transactionId: row.transaction_id || null,
    createdAt: iso(row.created_at),
    paidAt: iso(row.paid_at)
  };
}

function validPassengerNames(names) {
  return Array.isArray(names) &&
    names.length >= 1 &&
    names.length <= 6 &&
    names.every(name =>
      typeof name === "string" &&
      name.trim().length >= 2 &&
      name.trim().length <= 60
    );
}

function otpHash(paymentId, otp) {
  return crypto
    .createHash("sha256")
    .update(`${paymentId}:${String(otp).trim()}`)
    .digest("hex");
}

// --------------------------------------------------
// DATABASE MIGRATION
// This also runs against your existing Docker volume.
// --------------------------------------------------

async function initializeDatabase() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS payment_otp_sessions (
      payment_id UUID PRIMARY KEY
        REFERENCES payments(payment_id) ON DELETE CASCADE,
      otp_hash TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      expires_at TIMESTAMPTZ NOT NULL,
      verified_at TIMESTAMPTZ
    )
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_otp_sessions_expires
    ON payment_otp_sessions(expires_at)
  `);


  // INCIDENT INTELLIGENCE SCHEMA
  await pool.query(`
    ALTER TABLE incidents
      ADD COLUMN IF NOT EXISTS instance TEXT,
      ADD COLUMN IF NOT EXISTS method TEXT,
      ADD COLUMN IF NOT EXISTS path TEXT,
      ADD COLUMN IF NOT EXISTS status_code INTEGER
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_incidents_status
    ON incidents(status)
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_incidents_trace_id
    ON incidents(trace_id)
  `);

  console.log("Database schema checked successfully.");
}

// --------------------------------------------------
// HEALTH AND READINESS
// --------------------------------------------------

app.get("/health", (req, res) => {
  res.json({
    status: "UP",
    service: "Rail Range",
    instance: INSTANCE,
    timestamp: new Date().toISOString()
  });
});

app.get("/ready", asyncRoute(async (req, res) => {
  await pool.query("SELECT 1");

  res.json({
    status: "READY",
    database: "CONNECTED",
    instance: INSTANCE
  });
}));

// --------------------------------------------------
// STATIONS
// --------------------------------------------------

app.get("/api/stations", (req, res) => {
  res.json({
    stations,
    corridors: corridors.map(line => ({
      id: line.id,
      name: line.name
    }))
  });
});

// --------------------------------------------------
// FARE CALCULATOR
// --------------------------------------------------

app.post("/api/fare", (req, res) => {
  const {
    sourceId,
    destinationId,
    travelClass = "SECOND",
    journeyType = "SINGLE",
    passengerCount = 1
  } = req.body;

  const count = Number(passengerCount);

  if (!["FIRST", "SECOND"].includes(travelClass)) {
    return res.status(400).json({ error: "Invalid class." });
  }

  if (!["SINGLE", "RETURN"].includes(journeyType)) {
    return res.status(400).json({ error: "Invalid journey type." });
  }

  if (!Number.isInteger(count) || count < 1 || count > 6) {
    return res.status(400).json({
      error: "Passenger count must be between 1 and 6."
    });
  }

  const route = getRoute(sourceId, destinationId);

  if (route.error) {
    return res.status(400).json({ error: route.error });
  }

  const fare = calculateFare(
    route.distance,
    travelClass,
    journeyType
  );

  res.json({
    ...fare,
    passengerCount: count,
    passengerTotal: fare.totalFare * count,
    source: route.source.name,
    destination: route.destination.name,
    lineName: route.lineName,
    routeStations: route.routeStations
  });
});

// --------------------------------------------------
// CREATE BOOKING - POSTGRESQL
// --------------------------------------------------

app.post("/api/bookings", asyncRoute(async (req, res) => {
  const {
    sourceId,
    destinationId,
    passengerNames,
    travelClass = "SECOND",
    journeyType = "SINGLE"
  } = req.body;

  if (!validPassengerNames(passengerNames)) {
    return res.status(400).json({
      error: "Enter 1 to 6 valid passenger names."
    });
  }

  if (!["FIRST", "SECOND"].includes(travelClass)) {
    return res.status(400).json({ error: "Invalid class." });
  }

  if (!["SINGLE", "RETURN"].includes(journeyType)) {
    return res.status(400).json({ error: "Invalid journey type." });
  }

  const route = getRoute(sourceId, destinationId);

  if (route.error) {
    return res.status(400).json({ error: route.error });
  }

  const fare = calculateFare(
    route.distance,
    travelClass,
    journeyType
  );

  const bookingId = crypto.randomUUID();
  const names = passengerNames.map(name => name.trim());
  const totalFare = fare.totalFare * names.length;

  const result = await pool.query(
    `INSERT INTO bookings (
      booking_id, passenger_names, source, destination,
      source_id, destination_id, line_name, route_stations,
      distance_km, travel_class, journey_type, fare, status
    ) VALUES (
      $1, $2::jsonb, $3, $4, $5, $6, $7, $8::jsonb,
      $9, $10, $11, $12, 'PENDING_PAYMENT'
    )
    RETURNING *`,
    [
      bookingId,
      JSON.stringify(names),
      route.source.name,
      route.destination.name,
      sourceId,
      destinationId,
      route.lineName,
      JSON.stringify(route.routeStations),
      route.distance.toFixed(1),
      travelClass,
      journeyType,
      totalFare
    ]
  );

  bookingMetric.inc();

  res.status(201).json({
    message: "Booking created. Complete payment to confirm.",
    booking: safeBooking(result.rows[0])
  });
}));

// --------------------------------------------------
// BOOKING HISTORY
// --------------------------------------------------

app.get("/api/bookings", asyncRoute(async (req, res) => {
  const result = await pool.query(
    "SELECT * FROM bookings ORDER BY created_at DESC LIMIT 200"
  );

  res.json({
    bookings: result.rows.map(safeBooking)
  });
}));

// --------------------------------------------------
// GET ONE BOOKING
// --------------------------------------------------

app.get("/api/bookings/:id", asyncRoute(async (req, res) => {
  const result = await pool.query(
    "SELECT * FROM bookings WHERE booking_id = $1",
    [req.params.id]
  );

  if (!result.rowCount) {
    return res.status(404).json({ error: "Booking not found." });
  }

  res.json({ booking: safeBooking(result.rows[0]) });
}));

// --------------------------------------------------
// INITIATE DEMO PAYMENT
// --------------------------------------------------

app.post("/api/payments/initiate", asyncRoute(async (req, res) => {
  const { bookingId, paymentMethod = "UPI" } = req.body;

  if (!bookingId) {
    return res.status(400).json({ error: "Booking ID is required." });
  }

  if (!["UPI", "CARD", "NETBANKING"].includes(paymentMethod)) {
    return res.status(400).json({ error: "Invalid payment method." });
  }

  const db = await pool.connect();

  try {
    await db.query("BEGIN");

    const bookingResult = await db.query(
      "SELECT * FROM bookings WHERE booking_id = $1 FOR UPDATE",
      [bookingId]
    );

    if (!bookingResult.rowCount) {
      await db.query("ROLLBACK");
      return res.status(404).json({ error: "Booking not found." });
    }

    const booking = bookingResult.rows[0];

    if (booking.status !== "PENDING_PAYMENT") {
      await db.query("ROLLBACK");
      return res.status(400).json({
        error: "Booking is not eligible for payment."
      });
    }

    const paymentId = crypto.randomUUID();

    const paymentResult = await db.query(
      `INSERT INTO payments (
        payment_id, booking_id, amount, payment_method, status
      ) VALUES ($1, $2, $3, $4, 'OTP_PENDING')
      RETURNING *`,
      [paymentId, bookingId, booking.fare, paymentMethod]
    );

    await db.query(
      "UPDATE bookings SET payment_id = $1 WHERE booking_id = $2",
      [paymentId, bookingId]
    );

    await db.query(
      `INSERT INTO payment_otp_sessions (
        payment_id, otp_hash, attempts, expires_at
      ) VALUES ($1, $2, 0, NOW() + INTERVAL '5 minutes')`,
      [paymentId, otpHash(paymentId, DEMO_OTP)]
    );

    await db.query("COMMIT");

    res.status(201).json({
      message: "Demo OTP generated.",
      paymentId,
      amount: Number(paymentResult.rows[0].amount),
      paymentMethod,
      expiresInSeconds: 300,
      demoOtp: DEMO_OTP
    });
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  } finally {
    db.release();
  }
}));

// --------------------------------------------------
// VERIFY OTP - SHARED ACROSS BOTH REPLICAS
// --------------------------------------------------

app.post("/api/payments/verify", asyncRoute(async (req, res) => {
  const { paymentId, otp } = req.body;

  if (!paymentId || !/^\d{6}$/.test(String(otp || "").trim())) {
    return res.status(400).json({
      error: "Enter a valid 6-digit OTP."
    });
  }

  const db = await pool.connect();

  try {
    await db.query("BEGIN");

    const joined = await db.query(
      `SELECT
        p.payment_id, p.booking_id, p.amount, p.payment_method,
        p.status AS payment_status, p.transaction_id,
        p.created_at AS payment_created_at, p.paid_at,
        b.booking_id AS b_booking_id, b.passenger_names,
        b.source, b.destination, b.source_id, b.destination_id,
        b.line_name, b.route_stations, b.distance_km,
        b.travel_class, b.journey_type, b.fare,
        b.status AS booking_status, b.payment_id AS b_payment_id,
        b.created_at AS booking_created_at, b.cancelled_at
      FROM payments p
      JOIN bookings b ON b.booking_id = p.booking_id
      WHERE p.payment_id = $1
      FOR UPDATE OF p, b`,
      [paymentId]
    );

    if (!joined.rowCount) {
      await db.query("ROLLBACK");
      return res.status(404).json({
        error: "Payment session not found."
      });
    }

    const row = joined.rows[0];

    const bookingRow = {
      booking_id: row.b_booking_id,
      passenger_names: row.passenger_names,
      source: row.source,
      destination: row.destination,
      line_name: row.line_name,
      route_stations: row.route_stations,
      distance_km: row.distance_km,
      travel_class: row.travel_class,
      journey_type: row.journey_type,
      fare: row.fare,
      status: row.booking_status,
      payment_id: row.b_payment_id,
      created_at: row.booking_created_at,
      cancelled_at: row.cancelled_at
    };

    if (row.payment_status === "SUCCESS") {
      await db.query("COMMIT");

      return res.json({
        message: "Payment already successful.",
        payment: safePayment({
          payment_id: row.payment_id,
          booking_id: row.booking_id,
          amount: row.amount,
          payment_method: row.payment_method,
          status: row.payment_status,
          transaction_id: row.transaction_id,
          created_at: row.payment_created_at,
          paid_at: row.paid_at
        }),
        booking: safeBooking(bookingRow)
      });
    }

    if (row.payment_status !== "OTP_PENDING") {
      await db.query("ROLLBACK");
      return res.status(400).json({
        error: "This payment session is no longer active."
      });
    }

    if (row.booking_status !== "PENDING_PAYMENT") {
      await db.query("ROLLBACK");
      return res.status(400).json({
        error: "Booking is no longer eligible for payment."
      });
    }

    const sessionResult = await db.query(
      "SELECT * FROM payment_otp_sessions WHERE payment_id = $1 FOR UPDATE",
      [paymentId]
    );

    if (!sessionResult.rowCount) {
      await db.query("ROLLBACK");
      return res.status(404).json({
        error: "Payment session not found."
      });
    }

    const session = sessionResult.rows[0];

    if (new Date(session.expires_at).getTime() < Date.now()) {
      await db.query(
        "UPDATE payments SET status = 'EXPIRED' WHERE payment_id = $1",
        [paymentId]
      );
      await db.query("COMMIT");

      paymentMetric.labels("EXPIRED").inc();

      return res.status(400).json({
        error: "OTP expired. Please initiate payment again."
      });
    }

    if (session.attempts >= 5) {
      await db.query(
        "UPDATE payments SET status = 'FAILED' WHERE payment_id = $1",
        [paymentId]
      );
      await db.query("COMMIT");

      paymentMetric.labels("FAILED").inc();

      return res.status(429).json({
        error: "Too many incorrect OTP attempts."
      });
    }

    const suppliedHash = Buffer.from(otpHash(paymentId, otp));
    const storedHash = Buffer.from(session.otp_hash);

    const matches = suppliedHash.length === storedHash.length &&
      crypto.timingSafeEqual(suppliedHash, storedHash);

    if (!matches) {
      const attempts = session.attempts + 1;

      await db.query(
        "UPDATE payment_otp_sessions SET attempts = $1 WHERE payment_id = $2",
        [attempts, paymentId]
      );

      if (attempts >= 5) {
        await db.query(
          "UPDATE payments SET status = 'FAILED' WHERE payment_id = $1",
          [paymentId]
        );
      }

      await db.query("COMMIT");

      if (attempts >= 5) {
        paymentMetric.labels("FAILED").inc();

        return res.status(429).json({
          error: "Too many incorrect OTP attempts."
        });
      }

      return res.status(400).json({
        error: "Incorrect OTP.",
        attemptsRemaining: 5 - attempts
      });
    }

    const transactionId = crypto.randomUUID();

    const paymentResult = await db.query(
      `UPDATE payments
       SET status = 'SUCCESS', transaction_id = $1, paid_at = NOW()
       WHERE payment_id = $2
       RETURNING *`,
      [transactionId, paymentId]
    );

    const bookingResult = await db.query(
      `UPDATE bookings
       SET status = 'CONFIRMED'
       WHERE booking_id = $1
       RETURNING *`,
      [row.booking_id]
    );

    await db.query(
      `UPDATE payment_otp_sessions
       SET verified_at = NOW()
       WHERE payment_id = $1`,
      [paymentId]
    );

    await db.query("COMMIT");

    paymentMetric.labels("SUCCESS").inc();

    res.json({
      message: "Payment successful. Ticket confirmed!",
      payment: safePayment(paymentResult.rows[0]),
      booking: safeBooking(bookingResult.rows[0])
    });
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  } finally {
    db.release();
  }
}));

// --------------------------------------------------
// PAYMENT DETAILS
// --------------------------------------------------

app.get("/api/payments/:id", asyncRoute(async (req, res) => {
  const result = await pool.query(
    "SELECT * FROM payments WHERE payment_id = $1",
    [req.params.id]
  );

  if (!result.rowCount) {
    return res.status(404).json({ error: "Payment not found." });
  }

  res.json({ payment: safePayment(result.rows[0]) });
}));

// --------------------------------------------------
// CANCEL BOOKING
// --------------------------------------------------

app.post("/api/bookings/:id/cancel", asyncRoute(async (req, res) => {
  const db = await pool.connect();

  try {
    await db.query("BEGIN");

    const result = await db.query(
      "SELECT * FROM bookings WHERE booking_id = $1 FOR UPDATE",
      [req.params.id]
    );

    if (!result.rowCount) {
      await db.query("ROLLBACK");
      return res.status(404).json({ error: "Booking not found." });
    }

    const booking = result.rows[0];

    if (booking.status === "CANCELLED") {
      await db.query("ROLLBACK");
      return res.status(400).json({
        error: "This booking is already cancelled."
      });
    }

    if (!["PENDING_PAYMENT", "CONFIRMED"].includes(booking.status)) {
      await db.query("ROLLBACK");
      return res.status(400).json({
        error: "This booking cannot be cancelled."
      });
    }

    const updated = await db.query(
      `UPDATE bookings
       SET status = 'CANCELLED', cancelled_at = NOW()
       WHERE booking_id = $1
       RETURNING *`,
      [req.params.id]
    );

    if (booking.payment_id) {
      await db.query(
        `UPDATE payments
         SET status = CASE
           WHEN status = 'OTP_PENDING' THEN 'CANCELLED'
           ELSE status
         END
         WHERE payment_id = $1`,
        [booking.payment_id]
      );

      await db.query(
        "DELETE FROM payment_otp_sessions WHERE payment_id = $1",
        [booking.payment_id]
      );
    }

    await db.query("COMMIT");

    res.json({
      message: "Booking cancelled successfully. Demo cancellation does not issue a real refund.",
      booking: safeBooking(updated.rows[0])
    });
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  } finally {
    db.release();
  }
}));

// --------------------------------------------------
// REAL DOCKER INSTANCE INFORMATION
// --------------------------------------------------

app.get("/api/system", asyncRoute(async (req, res) => {
  const dbResult = await pool.query("SELECT 1 AS connected");

  res.json({
    loadBalancer: "Nginx least_conn",
    mode: "Docker backend replicas",
    instance: INSTANCE,
    database: dbResult.rowCount ? "CONNECTED" : "UNKNOWN",
    fareConfiguration: FARE
  });
}));

// --------------------------------------------------
// PROMETHEUS METRICS
// --------------------------------------------------


// RAILRANGE ADMIN AUTHENTICATION
function requireAdmin(req, res, next) {
  const configuredToken = process.env.RAILRANGE_ADMIN_TOKEN;
  const authHeader = req.get("authorization") || "";
  const suppliedToken = authHeader.startsWith("Bearer ")
    ? authHeader.slice(7).trim()
    : "";

  if (!configuredToken) {
    return res.status(503).json({ error: "Admin authentication is not configured" });
  }

  const expected = Buffer.from(configuredToken);
  const supplied = Buffer.from(suppliedToken);
  const valid = expected.length === supplied.length &&
    crypto.timingSafeEqual(expected, supplied);

  if (!valid) {
    return res.status(401).json({ error: "Unauthorized" });
  }

  res.set("Cache-Control", "no-store");
  next();
}

function isValidIncidentId(id) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
}

// GET INCIDENT LIST
app.get("/api/admin/incidents", requireAdmin, asyncRoute(async (req, res) => {
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 100);
  const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);

  const [incidentsResult, countResult] = await Promise.all([
    pool.query(
      `SELECT incident_id, title, severity, status, description, trace_id,
              started_at, detected_at, recovered_at, instance, method,
              path, status_code
       FROM incidents
       ORDER BY started_at DESC
       LIMIT $1 OFFSET $2`,
      [limit, offset]
    ),
    pool.query("SELECT COUNT(*)::int AS total FROM incidents")
  ]);

  res.json({
    total: countResult.rows[0].total,
    limit,
    offset,
    incidents: incidentsResult.rows
  });
}));

// GET ONE INCIDENT
app.get("/api/admin/incidents/:id", requireAdmin, asyncRoute(async (req, res) => {
  if (!isValidIncidentId(req.params.id)) {
    return res.status(400).json({ error: "Invalid incident ID" });
  }

  const result = await pool.query(
    `SELECT incident_id, title, severity, status, description, trace_id,
            started_at, detected_at, recovered_at, instance, method,
            path, status_code
     FROM incidents WHERE incident_id = $1`,
    [req.params.id]
  );

  if (result.rowCount === 0) {
    return res.status(404).json({ error: "Incident not found" });
  }

  res.json({ incident: result.rows[0] });
}));

// RESOLVE INCIDENT
app.patch("/api/admin/incidents/:id/resolve", requireAdmin, asyncRoute(async (req, res) => {
  if (!isValidIncidentId(req.params.id)) {
    return res.status(400).json({ error: "Invalid incident ID" });
  }

  const result = await pool.query(
    `UPDATE incidents
     SET status = 'RESOLVED',
         recovered_at = COALESCE(recovered_at, NOW())
     WHERE incident_id = $1
     RETURNING incident_id, title, severity, status, trace_id,
               started_at, detected_at, recovered_at, instance,
               method, path, status_code`,
    [req.params.id]
  );

  if (result.rowCount === 0) {
    return res.status(404).json({ error: "Incident not found" });
  }

  res.json({
    message: "Incident marked as resolved",
    incident: result.rows[0]
  });
}));

// INCIDENT STATISTICS
app.get("/api/admin/incident-stats", requireAdmin, asyncRoute(async (req, res) => {
  const [statsResult, severityResult] = await Promise.all([
    pool.query(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE status = 'OPEN')::int AS open,
              COUNT(*) FILTER (WHERE status = 'ACKNOWLEDGED')::int AS acknowledged,
              COUNT(*) FILTER (WHERE status = 'RESOLVED')::int AS resolved,
              COUNT(*) FILTER (
                WHERE started_at >= NOW() - INTERVAL '24 hours'
              )::int AS last_24_hours
       FROM incidents`
    ),
    pool.query(
      `SELECT severity, COUNT(*)::int AS count
       FROM incidents GROUP BY severity ORDER BY severity`
    )
  ]);

  res.json({
    ...statsResult.rows[0],
    bySeverity: severityResult.rows
  });
}));

app.get("/metrics", asyncRoute(async (req, res) => {
  res.set("Content-Type", register.contentType);
  res.end(await register.metrics());
}));

// --------------------------------------------------
// FRONTEND AND 404 HANDLING
// --------------------------------------------------

app.use(express.static(publicDirectory));

app.use((req, res) => {
  if (req.path.startsWith("/api/")) {
    return res.status(404).json({
      error: "API endpoint not found",
      path: req.originalUrl
    });
  }

  res.status(404).send("Page not found");
});

// --------------------------------------------------
// ERROR HANDLER
// Automatically records unexpected server-side failures.

app.use(async (err, req, res, next) => {
  const statusCode = Number(err.status || err.statusCode || 500);
  const safeStatus = statusCode >= 400 && statusCode <= 599
    ? statusCode
    : 500;

  console.error(JSON.stringify({
    level: "error",
    timestamp: new Date().toISOString(),
    traceId: req.traceId || null,
    otelTraceId: req.otelTraceId || null,
    instance: INSTANCE,
    method: req.method,
    path: req.originalUrl,
    status: safeStatus,
    message: err.message
  }));

  if (res.headersSent) return next(err);

  // Only unexpected server failures become incidents.
  if (safeStatus >= 500) {
    try {
      await pool.query(
        `INSERT INTO incidents
          (title, severity, status, description, trace_id,
           detected_at, instance, method, path, status_code)
         VALUES ($1, $2, 'OPEN', $3, $4, NOW(), $5, $6, $7, $8)`,
        [
          `API failure: ${req.method} ${req.path}`,
          "HIGH",
          String(err.message || "Unknown server error").slice(0, 2000),
          req.otelTraceId || req.traceId || null,
          INSTANCE,
          req.method,
          req.originalUrl.slice(0, 1000),
          safeStatus
        ]
      );

      console.error(
        `[RailRange] Incident recorded for ${INSTANCE}: ${req.method} ${req.path}`
      );
    } catch (incidentError) {
      console.error(
        "[RailRange] Could not save incident:",
        incidentError.message
      );
    }
  }

  res.status(safeStatus >= 500 ? 500 : safeStatus).json({
    error: safeStatus >= 500
      ? "Internal server error"
      : err.message || "Request failed",
    traceId: req.traceId || null,
    instance: INSTANCE
  });
});

// STARTUP AND GRACEFUL SHUTDOWN
// --------------------------------------------------

let server;

async function start() {
  try {
    await pool.query("SELECT 1");
    await initializeDatabase();

    server = app.listen(PORT, "0.0.0.0", () => {
      console.log("----------------------------------");
      console.log("RAIL RANGE SERVER STARTED");
      console.log(`Port: ${PORT}`);
      console.log(`Instance: ${INSTANCE}`);
      console.log("Database: PostgreSQL connected");
      console.log("Load balancer: Nginx least_conn");
      console.log("----------------------------------");
    });
  } catch (error) {
    console.error("Startup failed:", error);
    process.exit(1);
  }
}

async function shutdown(signal) {
  console.log(`${signal} received. Shutting down...`);

  const forceExit = setTimeout(() => {
    console.error("Graceful shutdown timed out.");
    process.exit(1);
  }, 10000);

  forceExit.unref();

  try {
    if (server) {
      await new Promise((resolve, reject) => {
        server.close(error => {
          if (error) reject(error);
          else resolve();
        });
      });
    }

    await pool.end();
    await require("./instrumentation").shutdownTelemetry();

    clearTimeout(forceExit);
    process.exit(0);
  } catch (error) {
    console.error("Shutdown failed:", error);
    process.exit(1);
  }
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

start();
