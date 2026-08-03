# Corridor resolver fixtures

These fixtures are real WME map dumps produced by pasting `dev/dump-segments.console.js` into the WME developer-tools console.

Each fixture JSON file contains:

```json
{
    "mapCenter": {},
    "counts": {},
    "segmentRecords": [],
    "intents": []
}
```

Drop captured fixtures into this folder as `*.getall.json`. The corridor resolver test picks them up automatically and runs every fixture whose `intents` array is non-empty.
