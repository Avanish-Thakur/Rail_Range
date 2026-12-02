
const express = require("express");
const cors = require("cors");
const crypto = require("crypto");
const path = require("path");
const client = require("prom-client");
require("dotenv").config();

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());

const publicDirectory = path.join(__dirname, "../public");

// --------------------------------------------------
// CONFIGURABLE DEMO FARES
// You can change these values in .env.
// --------------------------------------------------

const FARE = {
  base: Number(process.env.BASE_FARE || 5),
  perKm: Number(process.env.PER_KM || 1),
  minimum: Number(process.env.MINIMUM_FARE || 5),
  rounding: Number(process.env.FARE_ROUNDING || 5),
  firstClassMultiplier: Number(process.env.FIRST_CLASS_MULTIPLIER || 2),
  returnMultiplier: Number(process.env.RETURN_MULTIPLIER || 2)
};

const DEMO_OTP = process.env.DEMO_OTP || "123456";

// --------------------------------------------------
// DEMO MUMBAI LOCAL STATION DATA
// Distances are approximate demo route distances.
// --------------------------------------------------

const corridors = [
  {
    id: "CENTRAL",
    name: "Central Line",
    stations: [
      ["CSMT", 0],
      ["Masjid", 1.2],
      ["Sandhurst Road", 2.3],
      ["Byculla", 4.1],
      ["Chinchpokli", 5.2],
      ["Curry Road", 6.1],
      ["Parel", 7.2],
      ["Dadar", 8.5],
      ["Matunga", 10],
      ["Sion", 11.5],
      ["Kurla", 13.5],
      ["Vidyavihar", 15],
      ["Ghatkopar", 16.5],
      ["Vikhroli", 20],
      ["Kanjurmarg", 22],
      ["Bhandup", 24],
      ["Nahur", 26],
      ["Mulund", 28],
      ["Thane", 32],
      ["Kalwa", 35],
      ["Mumbra", 40],
      ["Diva", 45],
      ["Dombivli", 50],
      ["Thakurli", 53],
      ["Kalyan", 56]
    ]
  },
  {
    id: "WESTERN",
    name: "Western Line",
    stations: [
      ["Churchgate", 0],
      ["Marine Lines", 1.5],
      ["Charni Road", 3],
      ["Grant Road", 4.5],
      ["Mumbai Central", 6],
      ["Mahalaxmi", 7.5],
      ["Lower Parel", 9],
      ["Prabhadevi", 10.5],
      ["Dadar", 12],
      ["Matunga Road", 13.5],
      ["Mahim", 15],
      ["Bandra", 17],
      ["Khar Road", 19],
      ["Santacruz", 21],
      ["Vile Parle", 23],
      ["Andheri", 25],
      ["Jogeshwari", 28],
      ["Goregaon", 31],
      ["Malad", 34],
      ["Kandivali", 37],
      ["Borivali", 40],
      ["Dahisar", 44],
      ["Mira Road", 48],
      ["Bhayandar", 52],
      ["Naigaon", 57],
      ["Vasai Road", 62],
      ["Nalasopara", 67],
      ["Virar", 72]
    ]
  },
  {
    id: "HARBOUR",
    name: "Harbour Line",
    stations: [
      ["CSMT", 0],
      ["Masjid", 1.2],
      ["Sandhurst Road", 2.3],
      ["Dockyard Road", 3.8],
      ["Reay Road", 5],
      ["Cotton Green", 6.2],
      ["Sewri", 7.5],
      ["Wadala Road", 9],
      ["GTB Nagar", 11],
      ["Chunabhatti", 13],
      ["Kurla", 15],
      ["Tilak Nagar", 17],
      ["Chembur", 19],
      ["Govandi", 21],
      ["Mankhurd", 23],
      ["Vashi", 29],
      ["Sanpada", 31],
      ["Juinagar", 34],
      ["Nerul", 37],
      ["Seawoods", 39],
      ["CBD Belapur", 43],
      ["Kharghar", 47],
      ["Mansarovar", 50],
      ["Khandeshwar", 53],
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
// IN-MEMORY DEMO DATABASE
// Data resets when the server restarts.
// --------------------------------------------------

const bookings = new Map();
const payments = new Map();
const otpSessions = new Map();

// --------------------------------------------------
// PROMETHEUS METRICS
// --------------------------------------------------

const register = new client.Registry();

register.setDefaultLabels({
  application: "rail-range"
});

const requestsMetric = new client.Counter({
  name: "rail_range_requests_total",
  help: "Total API requests",
  labelNames: ["method", "route", "status", "worker"]
});

const workerMetric = new client.Counter({
  name: "rail_range_worker_requests_total",
  help: "Requests handled by logical load balancer workers",
  labelNames: ["worker"]
});

const bookingMetric = new client.Counter({
  name: "rail_range_bookings_total",
  help: "Total bookings"
});

const paymentMetric = new client.Counter({
  name: "rail_range_payments_total",
  help: "Payment results",
  labelNames: ["status"]
});

const durationMetric = new client.Histogram({
  name: "rail_range_request_duration_seconds",
  help: "API request duration",
  labelNames: ["method", "route"],
  buckets: [0.01, 0.05, 0.1, 0.3, 0.5, 1, 2, 5]
});

register.registerMetric(requestsMetric);
register.registerMetric(workerMetric);
register.registerMetric(bookingMetric);
register.registerMetric(paymentMetric);
register.registerMetric(durationMetric);

// --------------------------------------------------
// ROUND-ROBIN LOAD BALANCER DEMO
// Three logical workers share this one Node process.
// This is a demonstration, not real multi-server scaling.
// --------------------------------------------------

const workers = ["worker-1", "worker-2", "worker-3"];
let nextWorker = 0;

app.use("/api", (req, res, next) => {
  const worker = workers[nextWorker];

  nextWorker = (nextWorker + 1) % workers.length;

  req.worker = worker;
  req.traceId = crypto.randomUUID();

  res.setHeader("X-Load-Balancer-Worker", worker);
  res.setHeader("X-Trace-ID", req.traceId);

  workerMetric.labels(worker).inc();

  next();
});

// --------------------------------------------------
// REQUEST MONITORING AND STRUCTURED LOGGING
// --------------------------------------------------

app.use((req, res, next) => {
  const start = Date.now();

  res.on("finish", () => {
    if (req.path.startsWith("/api")) {
      const route = req.route?.path || req.path;
      const duration = (Date.now() - start) / 1000;

      requestsMetric.labels(
        req.method,
        route,
        String(res.statusCode),
        req.worker || "none"
      ).inc();

      durationMetric.labels(req.method, route).observe(duration);

      console.log(JSON.stringify({
        timestamp: new Date().toISOString(),
        traceId: req.traceId || "none",
        worker: req.worker || "none",
        method: req.method,
        path: req.originalUrl,
        status: res.statusCode,
        durationMs: Date.now() - start
      }));
    }
  });

  next();
});

// --------------------------------------------------
// HELPER FUNCTIONS
// --------------------------------------------------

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
    journeyType,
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

function safeBooking(booking) {
  return {
    bookingId: booking.bookingId,
    passengerNames: booking.passengerNames,
    passengerCount: booking.passengerNames.length,
    source: booking.source,
    destination: booking.destination,
    lineName: booking.lineName,
    routeStations: booking.routeStations,
    distanceKm: booking.distanceKm,
    travelClass: booking.travelClass,
    journeyType: booking.journeyType,
    fare: booking.fare,
    status: booking.status,
    paymentId: booking.paymentId || null,
    createdAt: booking.createdAt,
    cancelledAt: booking.cancelledAt || null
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

// --------------------------------------------------
// HEALTH API
// --------------------------------------------------

app.get("/health", (req, res) => {
  res.json({
    status: "UP",
    service: "Rail Range",
    timestamp: new Date().toISOString()
  });
});

// --------------------------------------------------
// STATION API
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
// FARE CALCULATOR API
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
// CREATE BOOKING
// --------------------------------------------------

app.post("/api/bookings", (req, res) => {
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

  const booking = {
    bookingId: crypto.randomUUID(),
    passengerNames: passengerNames.map(name => name.trim()),
    source: route.source.name,
    destination: route.destination.name,
    sourceId,
    destinationId,
    lineName: route.lineName,
    routeStations: route.routeStations,
    distanceKm: Number(route.distance.toFixed(1)),
    travelClass,
    journeyType,
    fare: fare.totalFare * passengerNames.length,
    status: "PENDING_PAYMENT",
    createdAt: new Date().toISOString()
  };

  bookings.set(booking.bookingId, booking);
  bookingMetric.inc();

  res.status(201).json({
    message: "Booking created. Complete payment to confirm.",
    booking: safeBooking(booking)
  });
});

// --------------------------------------------------
// BOOKING HISTORY
// --------------------------------------------------

app.get("/api/bookings", (req, res) => {
  const history = Array.from(bookings.values())
    .sort((a, b) =>
      new Date(b.createdAt) - new Date(a.createdAt)
    )
    .map(safeBooking);

  res.json({ bookings: history });
});

// --------------------------------------------------
// GET ONE BOOKING
// --------------------------------------------------

app.get("/api/bookings/:id", (req, res) => {
  const booking = bookings.get(req.params.id);

  if (!booking) {
    return res.status(404).json({ error: "Booking not found." });
  }

  res.json({ booking: safeBooking(booking) });
});

// --------------------------------------------------
// INITIATE DEMO PAYMENT
// --------------------------------------------------

app.post("/api/payments/initiate", (req, res) => {
  const { bookingId, paymentMethod = "UPI" } = req.body;

  const booking = bookings.get(bookingId);

  if (!booking) {
    return res.status(404).json({ error: "Booking not found." });
  }

  if (booking.status !== "PENDING_PAYMENT") {
    return res.status(400).json({
      error: "Booking is not eligible for payment."
    });
  }

  if (!["UPI", "CARD", "NETBANKING"].includes(paymentMethod)) {
    return res.status(400).json({ error: "Invalid payment method." });
  }

  const paymentId = crypto.randomUUID();

  const payment = {
    paymentId,
    bookingId,
    amount: booking.fare,
    paymentMethod,
    status: "OTP_PENDING",
    createdAt: new Date().toISOString()
  };

  payments.set(paymentId, payment);

  otpSessions.set(paymentId, {
    otp: DEMO_OTP,
    attempts: 0,
    expiresAt: Date.now() + 5 * 60 * 1000,
    verified: false
  });

  booking.paymentId = paymentId;

  res.status(201).json({
    message: "Demo OTP generated.",
    paymentId,
    amount: payment.amount,
    paymentMethod,
    expiresInSeconds: 300,
    demoOtp: DEMO_OTP
  });
});

// --------------------------------------------------
// VERIFY DEMO OTP
// --------------------------------------------------

app.post("/api/payments/verify", (req, res) => {
  const { paymentId, otp } = req.body;

  const payment = payments.get(paymentId);
  const session = otpSessions.get(paymentId);

  if (!payment || !session) {
    return res.status(404).json({
      error: "Payment session not found."
    });
  }

  if (payment.status === "SUCCESS") {
    const existingBooking = bookings.get(payment.bookingId);

    return res.json({
      message: "Payment already successful.",
      payment,
      booking: safeBooking(existingBooking)
    });
  }

  if (payment.status !== "OTP_PENDING") {
    return res.status(400).json({
      error: "This payment session is no longer active."
    });
  }

  if (Date.now() > session.expiresAt) {
    payment.status = "EXPIRED";
    paymentMetric.labels("EXPIRED").inc();

    return res.status(400).json({
      error: "OTP expired. Please initiate payment again."
    });
  }

  session.attempts++;

  if (session.attempts > 5) {
    payment.status = "FAILED";
    paymentMetric.labels("FAILED").inc();

    return res.status(429).json({
      error: "Too many incorrect OTP attempts."
    });
  }

  if (String(otp).trim() !== session.otp) {
    return res.status(400).json({
      error: "Incorrect OTP.",
      attemptsRemaining: 5 - session.attempts
    });
  }

  const booking = bookings.get(payment.bookingId);

  if (!booking || booking.status !== "PENDING_PAYMENT") {
    return res.status(400).json({
      error: "Booking is no longer eligible for payment."
    });
  }

  session.verified = true;

  payment.status = "SUCCESS";
  payment.transactionId = crypto.randomUUID();
  payment.paidAt = new Date().toISOString();

  booking.status = "CONFIRMED";

  paymentMetric.labels("SUCCESS").inc();

  res.json({
    message: "Payment successful. Ticket confirmed!",
    payment,
    booking: safeBooking(booking)
  });
});

// --------------------------------------------------
// PAYMENT DETAILS
// --------------------------------------------------

app.get("/api/payments/:id", (req, res) => {
  const payment = payments.get(req.params.id);

  if (!payment) {
    return res.status(404).json({ error: "Payment not found." });
  }

  res.json({ payment });
});

// --------------------------------------------------
// CANCEL BOOKING
// --------------------------------------------------

app.post("/api/bookings/:id/cancel", (req, res) => {
  const booking = bookings.get(req.params.id);

  if (!booking) {
    return res.status(404).json({ error: "Booking not found." });
  }

  if (booking.status === "CANCELLED") {
    return res.status(400).json({
      error: "This booking is already cancelled."
    });
  }

  if (!["PENDING_PAYMENT", "CONFIRMED"].includes(booking.status)) {
    return res.status(400).json({
      error: "This booking cannot be cancelled."
    });
  }

  booking.status = "CANCELLED";
  booking.cancelledAt = new Date().toISOString();

  res.json({
    message: "Booking cancelled successfully. Demo cancellation does not issue a real refund.",
    booking: safeBooking(booking)
  });
});

// --------------------------------------------------
// LOAD BALANCER INFORMATION
// --------------------------------------------------

app.get("/api/system", async (req, res) => {
  const workerCounts = await workerMetric.get();

  res.json({
    loadBalancer: "Round Robin",
    mode: "Demo logical workers",
    workers,
    workerCounts: workerCounts.values,
    fareConfiguration: FARE
  });
});

// --------------------------------------------------
// PROMETHEUS METRICS
// --------------------------------------------------

app.get("/metrics", async (req, res) => {
  res.set("Content-Type", register.contentType);
  res.end(await register.metrics());
});

// --------------------------------------------------
// FRONTEND AND JSON 404 HANDLING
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
// --------------------------------------------------

app.use((err, req, res, next) => {
  console.error("Server error:", err);

  res.status(500).json({
    error: "Internal server error"
  });
});

app.listen(PORT, "0.0.0.0", () => {
  console.log("----------------------------------");
  console.log("RAIL RANGE SERVER STARTED");
  console.log(`Port: ${PORT}`);
  console.log(`Demo OTP: ${DEMO_OTP}`);
  console.log("Load balancer: Round Robin");
  console.log("Workers: worker-1, worker-2, worker-3");
  console.log("----------------------------------");
});
