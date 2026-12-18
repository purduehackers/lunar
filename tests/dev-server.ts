import server from "../api/ws.js";
server.listen(Number(process.env.PORT || 4322), "127.0.0.1");
