#pragma once

#include <nlohmann/json.hpp>
#include <rtc/rtc.hpp>

#include <cstdint>
#include <functional>
#include <memory>
#include <mutex>
#include <string>

// The control link: a WebSocket server that the signaling server connects to.
// JSON text messages travel in both directions (see docs/PROTOCOL.md).
//
// Only one signaling connection is used at a time. If a new one arrives, it
// replaces the old one and all calls are dropped, because the calls belonged
// to the old connection and nobody would ever tell us that they ended.
class ControlLink {
public:
	using MessageHandler = std::function<void(const nlohmann::json &)>;
	using DisconnectHandler = std::function<void()>;

	ControlLink(uint16_t port, std::string nodeId);

	void start(MessageHandler onMessage, DisconnectHandler onDisconnect);
	void stop();

	// Safe to call from any thread. Does nothing while no one is connected.
	void send(const nlohmann::json &message);

private:
	void accept(std::shared_ptr<rtc::WebSocket> client);

	const uint16_t mPort;
	const std::string mNodeId;
	MessageHandler mOnMessage;
	DisconnectHandler mOnDisconnect;

	std::mutex mMutex; // guards mClient
	std::shared_ptr<rtc::WebSocket> mClient;
	std::unique_ptr<rtc::WebSocketServer> mServer;
};
