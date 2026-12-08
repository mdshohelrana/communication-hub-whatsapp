.PHONY: db db-stop api connector linkedin-connector tiktok-connector migrate test install

db:  ## Start local PostgreSQL (Homebrew). Expects role/db `unified` / `unified_messaging`, password `unified`
	brew services start postgresql@17

db-stop:
	brew services stop postgresql@17

install:
	cd whatsapp-connector && npm install
	cd linkedin-connector && npm install
	cd tiktok-connector && npm install

migrate:
	cd backend/UnifiedMessaging.Api && dotnet ef database update

api:  ## Run the .NET unified API on :5080
	cd backend/UnifiedMessaging.Api && dotnet run

connector:  ## Run the Node/Baileys WhatsApp connector on :3001
	cd whatsapp-connector && npm start

linkedin-connector:  ## Run the Node/Voyager LinkedIn connector on :3002
	cd linkedin-connector && npm start

tiktok-connector:  ## Run the Node TikTok connector (OAuth API + DM session) on :3003
	cd tiktok-connector && npm start

test:
	dotnet test
