
const express = require("express");
const cors = require("cors");
const crypto = require("crypto");
const promClient = require("prom-client");
require("dotenv").config();

const app = express();
const PORT = process.env.PORT || 3000;

// Middleware
app.use(cors());
app.use(express.json());
app.use(express.static("public"));

// In-memory data for initial development
const trains = [
  { id: 1, name: "Fast Local", from: "CSMT", to: "Thane", fare: 25 },
  { id: 2, name: "Slow Local", from: "Dadar", to: "Kalyan", fare: 20 },
  { id: 3, name: "AC Local", from: "CSMT", to: "Panvel", fare: 65 }
];

const bookings = new Map();
const payments = new Map();
const idempotencyKeys = new Map();

// Prometheus metrics
promClient.collectDefaultMetrics();

const httpRequests = new promClient.Counter({
  name: "rail_http_requests_total",
  help: "Total HTTP requests",
  labelNames: ["method", "route", "status"]
});

const httpDuration = new promClient.Histogram({
  name: "rail_http_request_duration_seconds",
  help: "HTTP request duration",
  labelNames: ["method", "route"],
  buckets: [0.05, 0.1, 0.3, 0.5, 1, 2, 5]
});

// Request logging and metrics
app.use((req, res, next) => {
  const start = Date.now();
  req.traceId = crypto.randomUUID();

  res.setHeader("X-Trace-ID", req.traceId);

  res.on("finish", () => {
    const duration = (Date.now() - start) / 1000;
    const route = req.route?.path || req.path;

    httpRequests.inc({
      method: req.method,
      route,
      status: res.statusCode
    });

    httpDuration.observe(
      { method: req.method, route },
      duration
    );

    console.log(JSON.stringify({
      timestamp: new Date().toISOString(),
      level: "info",
      traceId: req.traceId,
      method: req.method,
      route,
      status: res.statusCode,
      durationSeconds: duration
    }));
  });

  next();
});

// Health check
app.get("/health", (req, res) => {
  res.json({
    status: "healthy",
    service: "Rail Range",
    timestamp: new Date().toISOString()
  });
});

// Train routes
app.get("/api/trains", (req, res) => {
  res.json(trains);
});

// Book a ticket
app.post("/api/bookings", (req, res) => {
  const { trainId, passengerName } = req.body;
  const idempotencyKey = req.headers["idempotency-key"];

  if (!trainId || !passengerName) {
    return res.status(400).json({
      error: "trainId and passengerName are required"
    });
  }

  if (idempotencyKey && idempotencyKeys.has(idempotencyKey)) {
    return res.json(idempotencyKeys.get(idempotencyKey));
  }

  const train = trains.find(t => t.id === Number(trainId));

  if (!train) {
    return res.status(404).json({
      error: "Train not found"
    });
  }

  const booking = {
    bookingId: crypto.randomUUID(),
    passengerName,
    train,
    status: "CONFIRMED",
    createdAt: new Date().toISOString()
  };

  bookings.set(booking.bookingId, booking);

  if (idempotencyKey) {
    idempotencyKeys.set(idempotencyKey, booking);
  }

  res.status(201).json(booking);
});

// Get booking status
app.get("/api/bookings/:id", (req, res) => {
  const booking = bookings.get(req.params.id);

  if (!booking) {
    return res.status(404).json({
      error: "Booking not found"
    });
  }

  res.json(booking);
});

// Cancel a ticket
app.post("/api/bookings/:id/cancel", (req, res) => {
  const booking = bookings.get(req.params.id);

  if (!booking) {
    return res.status(404).json({
      error: "Booking not found"
    });
  }

  if (booking.status === "CANCELLED") {
    return res.json(booking);
  }

  booking.status = "CANCELLED";
  booking.cancelledAt = new Date().toISOString();

  res.json(booking);
});

// Simulated payment
app.post("/api/payments", (req, res) => {
  const { bookingId } = req.body;

  const booking = bookings.get(bookingId);

  if (!booking || booking.status !== "CONFIRMED") {
    return res.status(400).json({
      error: "Valid confirmed booking required"
    });
  }

  const payment = {
    transactionId: crypto.randomUUID(),
    bookingId,
    amount: booking.train.fare,
    status: "SUCCESS",
    createdAt: new Date().toISOString()
  };

  payments.set(payment.transactionId, payment);

  res.status(201).json(payment);
});

// Payment status
app.get("/api/payments/:id", (req, res) => {
  const payment = payments.get(req.params.id);

  if (!payment) {
    return res.status(404).json({
      error: "Payment not found"
    });
  }

  res.json(payment);
});

// Prometheus metrics endpoint
app.get("/metrics", async (req, res) => {
  res.set("Content-Type", promClient.register.contentType);
  res.end(await promClient.register.metrics());
});

// 404 handler
app.use((req, res) => {
  res.status(404).json({
    error: "Route not found"
  });
});

// Error handler
app.use((err, req, res, next) => {
  console.error(JSON.stringify({
    level: "error",
    traceId: req.traceId,
    message: err.message,
    timestamp: new Date().toISOString()
  }));

  res.status(500).json({
    error: "Internal server error",
    traceId: req.traceId
  });
});

app.listen(PORT, () => {
  console.log(`Rail Range server running on port ${PORT}`);
});
