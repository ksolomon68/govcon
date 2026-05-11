# EVOBRAND Federal Opportunity Tracker

A local SAM.gov opportunity tracker for EVOBRAND Concepts. Searches federal contract opportunities across six NAICS codes relevant to EVOBRAND's work.

## Quick Start

**1. Install dependencies**
```
npm install
```

**2. Start the server**
```
node server.js
```

**3. Open the app**
```
http://localhost:3000
```

**4. Enter your SAM.gov API key**
- Click **API Key** in the top-right header
- Paste your key and click **Save Key**
- Select NAICS codes and click **Search**

---

## Getting a SAM.gov API Key

1. Go to https://sam.gov/profile/details
2. Sign in or create an account
3. Navigate to **My Account → API Key**
4. Generate or copy your public API key

Public keys are free and allow up to ~1,000 requests/day.

---

## NAICS Codes Tracked

| Code   | Description                    |
|--------|-------------------------------|
| 541511 | Custom Computer Programming    |
| 541512 | Computer Systems Design        |
| 541519 | Other Computer Related Services|
| 541613 | Marketing Consulting           |
| 541810 | Advertising Agencies           |
| 541430 | Graphic Design Services        |

---

## Features

- Searches SAM.gov opportunities posted in the last 90 days
- Deduplicates results across NAICS codes
- Deadline color-coding: red (≤7 days), amber (≤30 days), green (>30 days)
- Set-aside filter (SBA, 8(a), WOSB, SDVOSB, HUBZone, etc.)
- Stats dashboard: total, urgent, soon, set-aside counts
- Client-side keyword filter + sort by deadline / posted date / agency
- Export filtered results to CSV
- API key stored in browser localStorage (never sent anywhere except SAM.gov)

---

## Project Structure

```
sam.gov/
├── server.js          Express server + SAM.gov proxy
├── package.json
├── README.md
└── public/
    └── index.html     Frontend (single file, no build step)
```
