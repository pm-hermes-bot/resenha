# frozen_string_literal: true

require "rails_helper"
require "jwt"
require_relative "../../../db/migrate/20241107000000_create_resenha_rooms"

RSpec.describe Resenha::LivekitToken do
  before do
    ActiveRecord::Migration.suppress_messages do
      unless ActiveRecord::Base.connection.table_exists?(:resenha_rooms)
        CreateResenhaRooms.new.change
      end
    end

    SiteSetting.resenha_enabled = true
    SiteSetting.resenha_allowed_groups = Group::AUTO_GROUPS[:everyone]
    SiteSetting.resenha_media_backend = "livekit"
    SiteSetting.resenha_livekit_url = "wss://livekit.example.com"
    SiteSetting.resenha_livekit_api_key = "test-key"
    SiteSetting.resenha_livekit_api_secret = "test-secret"
    SiteSetting.resenha_livekit_room_prefix = "resenha"
  end

  fab!(:creator, :admin)
  fab!(:user) { Fabricate(:user, trust_level: TrustLevel[2]) }
  fab!(:room) { Fabricate(:resenha_room, creator: creator, public: true) }

  let(:guardian) { Guardian.new(user) }

  def decoded_token(token)
    JWT.decode(token, SiteSetting.resenha_livekit_api_secret, true, algorithm: "HS256").first
  end

  it "raises a configuration error when LiveKit is not selected" do
    SiteSetting.resenha_media_backend = "p2p"

    expect { described_class.generate(room: room, user: user, guardian: guardian) }.to raise_error(
      Resenha::LivekitToken::ConfigurationError,
    )
  end

  it "raises a configuration error when required LiveKit settings are missing" do
    SiteSetting.resenha_livekit_api_secret = ""

    expect { described_class.generate(room: room, user: user, guardian: guardian) }.to raise_error(
      Resenha::LivekitToken::ConfigurationError,
    )
  end

  it "generates connection details for the room and user" do
    result = described_class.generate(room: room, user: user, guardian: guardian)
    payload = decoded_token(result[:token])

    expect(result[:url]).to eq("wss://livekit.example.com")
    expect(result[:room_name]).to eq("resenha-#{room.id}")
    expect(result[:identity]).to eq(user.id.to_s)
    expect(payload["iss"]).to eq("test-key")
    expect(payload["sub"]).to eq(user.id.to_s)
    expect(payload["name"]).to eq(user.username)
    expect(payload["video"]).to include(
      "roomJoin" => true,
      "room" => "resenha-#{room.id}",
      "canPublish" => true,
      "canSubscribe" => true,
    )
    expect(payload["exp"] - payload["nbf"]).to be_between(600, 605).inclusive

    metadata = JSON.parse(payload["metadata"])
    expect(metadata).to include(
      "user_id" => user.id,
      "username" => user.username,
      "room_id" => room.id,
      "role" => "participant",
    )
  end

  it "falls back to the default room prefix when the setting is blank" do
    SiteSetting.resenha_livekit_room_prefix = ""

    result = described_class.generate(room: room, user: user, guardian: guardian)

    expect(result[:room_name]).to eq("resenha-#{room.id}")
  end

  it "prevents stage listeners from publishing" do
    stage_room =
      Fabricate(
        :resenha_room,
        creator: creator,
        public: true,
        room_type: Resenha::Room::ROOM_TYPE_STAGE,
      )
    stage_room.room_memberships.create!(user: user, role: Resenha::RoomMembership::ROLE_PARTICIPANT)

    result = described_class.generate(room: stage_room, user: user, guardian: guardian)
    payload = decoded_token(result[:token])

    expect(payload["video"]["canPublish"]).to eq(false)
    expect(payload["video"]["canSubscribe"]).to eq(true)

    metadata = JSON.parse(payload["metadata"])
    expect(metadata["role"]).to eq("participant")
  end

  it "allows stage speakers to publish" do
    stage_room =
      Fabricate(
        :resenha_room,
        creator: creator,
        public: true,
        room_type: Resenha::Room::ROOM_TYPE_STAGE,
      )
    stage_room.room_memberships.create!(user: user, role: Resenha::RoomMembership::ROLE_SPEAKER)

    result = described_class.generate(room: stage_room, user: user, guardian: Guardian.new(user))
    payload = decoded_token(result[:token])

    expect(payload["video"]["canPublish"]).to eq(true)
  end
end
