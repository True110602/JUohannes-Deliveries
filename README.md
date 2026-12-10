# Mr L Delivery and Errands Services

Node.js / Express / MongoDB platform with customer, driver, merchant and admin dashboards, real-time tracking (Socket.io + Leaflet) and an Android app via Capacitor.

## Run locally

    cp .env.example .env   # set JWT_SECRET and MONGODB_URI
    npm install
    npm start

## Build the Android app

    npm install
    npx capacitor-assets generate --android   # icons + splash from resources/ (Mr L logo)
    npx cap sync android
    npx cap open android

The Android package id is still `com.johannes.deliveries` on purpose: changing it would stop existing installs from updating. The visible app name is "Mr L".
