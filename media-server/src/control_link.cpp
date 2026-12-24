#include "control_link.hpp"

#include "log.hpp"

#include <exception>
#include <utility>
#include <variant>

using nlohmann::json;

ControlLink::ControlLink(uint16_t port, std::string nodeId)
    : mPort(port), mNodeId(std::move(nodeId)) {}

void ControlLink::start(MessageHandler onMessage, DisconnectHandler onDisconnect) {
	mOnMessage = std::move(onMessage);
	mOnDisconnect = std::move(onDisconnect);

	rtc::WebSocketServer::Configuration config;
	config.port = mPort;
	mServer = std::make_unique<rtc::WebSocketServer>(config);
	mServer->onClient([this](std::shared_ptr<rtc::WebSocket> client) { accept(std::move(client)); });
}

void ControlLink::stop() {
	if (mServer)
		mServer->stop();

	std::shared_ptr<rtc::WebSocket> client;
	{
		std::lock_guard<std::mutex> lock(mMutex);
		client = std::move(mClient);
	}
	if (client)
		client->close();
}

void ControlLink::accept(std::shared_ptr<rtc::WebSocket> client) {
	std::shared_ptr<rtc::WebSocket> previous;
	{
		std::lock_guard<std::mutex> lock(mMutex);
		previous = std::exchange(mClient, client);
	}

	if (previous) {
		logInfo("a new signaling connection replaces the old one");
		previous->close();
		mOnDisconnect();
	}

	// The callbacks hold the socket weakly. A strong pointer here would make
	// the socket keep itself alive for ever.
	std::weak_ptr<rtc::WebSocket> weak = client;

	client->onOpen([this, weak]() {
		logInfo("signaling connected");
		if (auto socket = weak.lock())
			socket->send(json{{"type", "hello"}, {"node", mNodeId}}.dump());
	});

	client->onMessage([this, weak](rtc::message_variant data) {
		if (!std::holds_alternative<std::string>(data))
			return; // the protocol is text only

		// A connection that has been replaced has no say any more. Its calls
		// were already dropped, and a late "join" from it would create a peer
		// that the new connection knows nothing about.
		{
			std::lock_guard<std::mutex> lock(mMutex);
			if (mClient != weak.lock())
				return;
		}

		json message = json::parse(std::get<std::string>(data), nullptr, false);
		if (message.is_discarded() || !message.is_object()) {
			logError("ignored a control message that is not a JSON object");
			return;
		}
		mOnMessage(message);
	});

	client->onClosed([this, weak]() {
		bool wasCurrent = false;
		{
			std::lock_guard<std::mutex> lock(mMutex);
			if (mClient && mClient == weak.lock()) {
				mClient.reset();
				wasCurrent = true;
			}
		}
		if (wasCurrent) {
			logInfo("signaling disconnected");
			mOnDisconnect();
		}
	});
}

void ControlLink::send(const json &message) {
	std::shared_ptr<rtc::WebSocket> client;
	{
		std::lock_guard<std::mutex> lock(mMutex);
		client = mClient;
	}

	if (!client || !client->isOpen())
		return;

	try {
		client->send(message.dump());
	} catch (const std::exception &e) {
		logError(std::string("could not send a control message: ") + e.what());
	}
}
