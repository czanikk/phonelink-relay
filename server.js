#!/usr/bin/env node
/**
 * PhoneLink Global - Cloud Relay Server
 * 
 * Features:
 * - WebSocket relay between phone and controller
 * - Password authentication
 * - Device pairing and session management
 * - Health monitoring for automatic fallback
 * - Supports multiple simultaneous connections
 * 
 * Deploy to: Railway.app, Render.com, or any Node.js host
 */

const express = require('express');
const WebSocket = require('ws');
const http = require('http');
const cors = require('cors');
require('dotenv').config();

// Configuration
const PORT = process.env.PORT || 8080;
const RELAY_PASSWORD = process.env.RELAY_PASSWORD || 'change_me_in_production';

// Express app for health checks
const app = express();
app.use(cors());
app.use(express.json());

// Health check endpoint
app.get('/', (req, res) => {
  res.json({
    status: 'online',
    service: 'PhoneLink Global Relay',
    version: '1.0.0',
    connected_phones: phones.size,
    connected_controllers: controllers.size,
    uptime: process.uptime()
  });
});

app.get('/health', (req, res) => {
  res.json({ status: 'ok', timestamp: Date.now() });
});

// Create HTTP server
const server = http.createServer(app);

// WebSocket server
const wss = new WebSocket.Server({ server });

// Connected devices storage
const phones = new Map();      // deviceId -> WebSocket
const controllers = new Map(); // sessionId -> WebSocket
const sessions = new Map();    // sessionId -> deviceId

// Authentication
function authenticate(password) {
  return password === RELAY_PASSWORD;
}

// Generate unique ID
function generateId() {
  return Math.random().toString(36).substring(2) + Date.now().toString(36);
}

// WebSocket connection handler
wss.on('connection', (ws, req) => {
  console.log('[WebSocket] New connection from', req.socket.remoteAddress);
  
  let deviceType = null;  // 'phone' or 'controller'
  let deviceId = null;
  let sessionId = null;
  let authenticated = false;
  
  // Send connection acknowledgement
  ws.send(JSON.stringify({
    type: 'connected',
    message: 'PhoneLink Global Relay v1.0'
  }));
  
  ws.on('message', (data) => {
    try {
      const message = JSON.parse(data.toString());
      
      // Handle authentication
      if (message.type === 'auth') {
        if (!authenticate(message.password)) {
          ws.send(JSON.stringify({
            type: 'auth_failed',
            message: 'Invalid password'
          }));
          ws.close();
          return;
        }
        
        authenticated = true;
        deviceType = message.deviceType; // 'phone' or 'controller'
        deviceId = message.deviceId;
        
        if (deviceType === 'phone') {
          // Register phone
          if (phones.has(deviceId)) {
            // Disconnect old connection
            phones.get(deviceId).close();
          }
          phones.set(deviceId, ws);
          
          ws.send(JSON.stringify({
            type: 'auth_success',
            deviceId: deviceId,
            message: 'Phone registered successfully'
          }));
          
          console.log(`[Phone] ${deviceId} connected`);
          
          // Notify all controllers about phone availability
          broadcastToControllers({
            type: 'phone_online',
            deviceId: deviceId,
            deviceName: message.deviceName || 'Unknown'
          });
          
        } else if (deviceType === 'controller') {
          // Register controller
          sessionId = generateId();
          controllers.set(sessionId, ws);
          
          // List available phones
          const availablePhones = Array.from(phones.keys()).map(id => ({
            deviceId: id,
            status: 'online'
          }));
          
          ws.send(JSON.stringify({
            type: 'auth_success',
            sessionId: sessionId,
            availablePhones: availablePhones,
            message: 'Controller authenticated'
          }));
          
          console.log(`[Controller] Session ${sessionId} connected`);
        }
        
        return;
      }
      
      // Require authentication for other messages
      if (!authenticated) {
        ws.send(JSON.stringify({
          type: 'error',
          message: 'Not authenticated'
        }));
        return;
      }
      
      // Handle controller -> phone pairing
      if (message.type === 'pair' && deviceType === 'controller') {
        const targetDeviceId = message.deviceId;
        
        if (!phones.has(targetDeviceId)) {
          ws.send(JSON.stringify({
            type: 'error',
            message: 'Phone not connected'
          }));
          return;
        }
        
        sessions.set(sessionId, targetDeviceId);
        
        ws.send(JSON.stringify({
          type: 'paired',
          deviceId: targetDeviceId,
          message: 'Successfully paired with phone'
        }));
        
        console.log(`[Pair] Controller ${sessionId} paired with phone ${targetDeviceId}`);
        return;
      }
      
      // Relay messages between phone and controller
      if (deviceType === 'controller') {
        const targetDeviceId = sessions.get(sessionId);
        
        if (!targetDeviceId) {
          ws.send(JSON.stringify({
            type: 'error',
            message: 'Not paired with any phone. Send pair message first.'
          }));
          return;
        }
        
        const phoneWs = phones.get(targetDeviceId);
        
        if (!phoneWs || phoneWs.readyState !== WebSocket.OPEN) {
          ws.send(JSON.stringify({
            type: 'error',
            message: 'Phone disconnected'
          }));
          return;
        }
        
        // Forward message to phone
        phoneWs.send(JSON.stringify({
          type: 'command',
          sessionId: sessionId,
          data: message
        }));
        
      } else if (deviceType === 'phone') {
        // Phone sending response back to controller
        const targetSessionId = message.sessionId;
        const controllerWs = controllers.get(targetSessionId);
        
        if (controllerWs && controllerWs.readyState === WebSocket.OPEN) {
          controllerWs.send(JSON.stringify({
            type: 'response',
            deviceId: deviceId,
            data: message.data
          }));
        }
      }
      
    } catch (error) {
      console.error('[Error] Message processing failed:', error);
      ws.send(JSON.stringify({
        type: 'error',
        message: 'Invalid message format'
      }));
    }
  });
  
  ws.on('close', () => {
    if (deviceType === 'phone' && deviceId) {
      phones.delete(deviceId);
      console.log(`[Phone] ${deviceId} disconnected`);
      
      // Notify controllers
      broadcastToControllers({
        type: 'phone_offline',
        deviceId: deviceId
      });
      
    } else if (deviceType === 'controller' && sessionId) {
      controllers.delete(sessionId);
      sessions.delete(sessionId);
      console.log(`[Controller] Session ${sessionId} disconnected`);
    }
  });
  
  ws.on('error', (error) => {
    console.error('[WebSocket Error]', error);
  });
});

// Broadcast to all controllers
function broadcastToControllers(message) {
  controllers.forEach((ws) => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(message));
    }
  });
}

// Start server
server.listen(PORT, () => {
  console.log('='.repeat(60));
  console.log('📡 PhoneLink Global Relay Server');
  console.log('='.repeat(60));
  console.log(`🚀 Server running on port ${PORT}`);
  console.log(`🔒 Password authentication: ${RELAY_PASSWORD === 'change_me_in_production' ? '⚠️  DEFAULT (CHANGE!)' : '✅ Custom'}`);
  console.log(`🌐 WebSocket endpoint: ws://localhost:${PORT}`);
  console.log(`❤️  Health check: http://localhost:${PORT}/health`);
  console.log('='.repeat(60));
  console.log('Ready to relay connections...\n');
});

// Graceful shutdown
process.on('SIGTERM', () => {
  console.log('\n[Shutdown] Closing server gracefully...');
  
  // Close all WebSocket connections
  phones.forEach(ws => ws.close());
  controllers.forEach(ws => ws.close());
  
  server.close(() => {
    console.log('[Shutdown] Server closed');
    process.exit(0);
  });
});

// Monitor connections every 30 seconds
setInterval(() => {
  console.log(`[Status] Phones: ${phones.size}, Controllers: ${controllers.size}, Active Sessions: ${sessions.size}`);
}, 30000);
