# frozen_string_literal: true

require "base64"
require "json"
require "openssl"

begin
  require "livekit/utils"
  require "livekit/grants"
  require "livekit/access_token"
rescue LoadError
  nil
end

module Resenha
  class LivekitToken
    TTL_SECONDS = 10.minutes.to_i

    class ConfigurationError < StandardError
    end

    def self.generate(room:, user:, guardian:)
      new(room: room, user: user, guardian: guardian).generate
    end

    def initialize(room:, user:, guardian:)
      @room = room
      @user = user
      @guardian = guardian
    end

    def generate
      ensure_configured!

      { url: livekit_url, token: token, room_name: room_name, identity: identity }
    end

    private

    attr_reader :room, :user, :guardian

    def ensure_configured!
      if SiteSetting.resenha_media_backend != "livekit" || livekit_url.blank? || api_key.blank? ||
           api_secret.blank?
        raise ConfigurationError
      end
    end

    def token
      if defined?(LiveKit::AccessToken) && defined?(LiveKit::VideoGrant)
        livekit_sdk_token
      else
        direct_jwt_token
      end
    end

    def livekit_sdk_token
      token =
        LiveKit::AccessToken.new(
          api_key: api_key,
          api_secret: api_secret,
          identity: identity,
          ttl: TTL_SECONDS,
          name: user.username,
          metadata: metadata.to_json,
        )

      token.video_grant =
        LiveKit::VideoGrant.new(
          roomJoin: true,
          room: room_name,
          canPublish: can_publish?,
          canSubscribe: true,
        )

      token.to_jwt
    end

    def direct_jwt_token
      now = Time.now.to_i
      payload = {
        name: user.username,
        metadata: metadata.to_json,
        video: {
          roomJoin: true,
          room: room_name,
          canPublish: can_publish?,
          canSubscribe: true,
        },
        exp: now + TTL_SECONDS,
        nbf: now - 5,
        iss: api_key,
        sub: identity,
      }

      header = { alg: "HS256", typ: "JWT" }
      signing_input = [encoded_json(header), encoded_json(payload)].join(".")
      signature = OpenSSL::HMAC.digest("SHA256", api_secret, signing_input)

      [signing_input, base64url(signature)].join(".")
    end

    def encoded_json(value)
      base64url(value.to_json)
    end

    def base64url(value)
      Base64.urlsafe_encode64(value).delete("=")
    end

    def can_publish?
      !room.stage? || guardian.can_speak_in_resenha_room?(room)
    end

    def metadata
      { user_id: user.id, username: user.username, room_id: room.id, role: role }
    end

    def role
      room.room_memberships.find { |membership| membership.user_id == user.id }&.role_name ||
        "participant"
    end

    def room_name
      "#{SiteSetting.resenha_livekit_room_prefix.presence || "resenha"}-#{room.id}"
    end

    def identity
      user.id.to_s
    end

    def livekit_url
      SiteSetting.resenha_livekit_url
    end

    def api_key
      SiteSetting.resenha_livekit_api_key
    end

    def api_secret
      SiteSetting.resenha_livekit_api_secret
    end
  end
end
