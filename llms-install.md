# Installing the SignalCheckerHQ MCP server (for AI agents such as Cline)

This is a remote MCP server. There is nothing to clone, build or install, and no API key.

- Server URL: `https://signalcheckerhq.org/mcp`
- Transport: Streamable HTTP
- Authentication: none (no headers)

Add it to `cline_mcp_settings.json` under `mcpServers`:

```json
{
  "mcpServers": {
    "signalcheckerhq": {
      "type": "streamableHttp",
      "url": "https://signalcheckerhq.org/mcp",
      "disabled": false,
      "autoApprove": []
    }
  }
}
```

Set `type` to `streamableHttp` explicitly (without it, Cline assumes the older SSE transport).

To check it works, ask: "What is the liquidation price of a 10x BTC long at $50,000?" The `liquidation_price` tool should answer. All 6 tools are read-only: `check_signal_call`, `liquidation_price`, `position_size`, `leverage_survival`, `leverage_ceiling`, `crash_check`.
