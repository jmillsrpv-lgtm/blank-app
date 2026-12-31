# Cool Breeze Heating & Air

Open /hvac and use Start sample call. All sample events stay on this page. Choose a time, confirm and record the scheduled visit. Reset demo starts another take. No real appointments, calls or payments are created.

## Dedicated test calls

Use a separate test agent, a dedicated inbound number, and a public HTTPS deployment approved for this purpose. Keep it off customer phone lines. A protected Vercel preview will reject external Retell requests. Keep the rehearsal available until the full phone path is verified.

Configure RETELL_API_KEY for function signatures, NM_HVAC_DEMO_AGENT for this agent ID, NM_HVAC_DEMO_NUMBER in E.164, NM_HVAC_MONITOR_PASSWORD with a unique random value of at least 20 characters and a private BLOB_READ_WRITE_TOKEN. Redeploy. Open /hvac → Watch a test line. Type the monitor password before filming. Have a consenting participant use only fictional details. Disable storage of recordings and transcripts at the voice provider where possible. The monitor uses fixed aliases. Never ask for real customer information.

### Suggested agent instructions

You are Riley, the AI receptionist for Cool Breeze Heating & Air, a fictional scheduling demo. Open with “Thanks for calling Cool Breeze. I’m Riley, an AI receptionist. This is a demo and no technician will be sent. Please use made-up details only. May we record this demo for a video?” End the call if they decline. Arrange permission independently before recording begins. Only play the part of an appointment scheduler, never give repair advice. For any actual emergency tell them to contact local emergency services and end the demo. Never ask for a real address, name, payment or phone number.

Ask what they need. Use cooling for an AC blowing warm air in Flowood, maintenance for a heat pump tune-up in Brandon, or thermostat for thermostat service in Madison. Use hvac_demo with action check. Offer only returned times on the returned day, Central time. If full, say so and end. Repeat the selected date and time and get an explicit yes. Only then use action book with the exact returned date, time, scenario and confirmed true. Only say the demo appointment was booked when booked is true. Repeat the returned time. If unavailable, offer remaining times and ask again. On error say you could not confirm and never promise service.

### Custom function

Create hvac_demo as a POST to /api/hvac on the chosen origin. Keep the call envelope enabled, with args-only off. Use this parameter schema.

```json
{
  "type":"object",
  "properties":{
    "action":{"type":"string","enum":["check","book"]},
    "scenario":{"type":"string","enum":["cooling","maintenance","thermostat"]},
    "date":{"type":"string","description":"Exact YYYY-MM-DD returned by check"},
    "time":{"type":"string","enum":["9 AM","11 AM","2 PM"]},
    "confirmed":{"type":"boolean","description":"True only after the caller explicitly agrees"}
  },
  "required":["action"]
}
```

Run one consented inbound call before filming. Verify the monitor shows the correct slot and a second attempt cannot take it. The server stores a hashed call ID, scenario index and time in a private daily demo file. Delete expired demo files after the shoot. Test-line mode offers three slots on the next weekday. Local reset does not delete test-line reservations. Disable this agent and remove the demo settings when finished.
