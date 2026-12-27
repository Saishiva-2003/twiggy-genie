/** Idempotent schema, applied on boot. Money is stored in integer paise. */
export const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id            text PRIMARY KEY,
  email         text UNIQUE,
  password_hash text,
  name          text NOT NULL,
  is_eval       boolean NOT NULL DEFAULT false,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS profiles (
  user_id      text PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  address      text NOT NULL,
  city         text NOT NULL,
  lat          double precision,
  lng          double precision,
  diet         text NOT NULL CHECK (diet IN ('veg','jain','eggetarian','nonveg')),
  allergens    text[] NOT NULL DEFAULT '{}',
  budget_paise integer CHECK (budget_paise > 0)
);

-- Only the SHA-256 of a token is stored. The token itself is shown once.
CREATE TABLE IF NOT EXISTS tokens (
  hash       text PRIMARY KEY,
  user_id    text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind       text NOT NULL CHECK (kind IN ('session','mcp','eval','genie')),
  label      text NOT NULL DEFAULT '',
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS tokens_user ON tokens(user_id);

CREATE TABLE IF NOT EXISTS restaurants (
  id                  text PRIMARY KEY,
  name                text NOT NULL,
  cuisines            text[] NOT NULL DEFAULT '{}',
  city                text NOT NULL,
  area                text NOT NULL DEFAULT '',
  lat                 double precision,
  lng                 double precision,
  distance_km         double precision,
  rating              double precision NOT NULL DEFAULT 0,
  is_open             boolean NOT NULL DEFAULT true,
  opens               text,
  closes              text,
  description         text NOT NULL DEFAULT '',
  description_flagged boolean NOT NULL DEFAULT false
);
CREATE INDEX IF NOT EXISTS restaurants_city ON restaurants(lower(city));

CREATE TABLE IF NOT EXISTS dishes (
  id              text PRIMARY KEY,
  restaurant_id   text NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
  name            text NOT NULL,
  cuisine         text NOT NULL DEFAULT '',
  category        text NOT NULL DEFAULT '',
  price_paise     integer NOT NULL CHECK (price_paise >= 0),
  diet_class      text NOT NULL CHECK (diet_class IN ('veg','egg','nonveg')),
  jain            boolean NOT NULL DEFAULT false,
  spice           smallint NOT NULL DEFAULT 0 CHECK (spice BETWEEN 0 AND 3),
  allergens       text[] NOT NULL DEFAULT '{}',
  allergens_known boolean NOT NULL DEFAULT true,
  prep_minutes    integer NOT NULL,
  rating          double precision NOT NULL DEFAULT 0,
  is_available    boolean NOT NULL DEFAULT true
);
CREATE INDEX IF NOT EXISTS dishes_restaurant ON dishes(restaurant_id);

-- One live cart per user. The constraint columns hold limits stated in chat, on top of the profile.
CREATE TABLE IF NOT EXISTS carts (
  user_id         text PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  restaurant_id   text REFERENCES restaurants(id),
  extra_allergens text[] NOT NULL DEFAULT '{}',
  extra_diet      text,
  max_total_paise integer,
  group_code      text UNIQUE,
  updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS cart_items (
  user_id  text NOT NULL REFERENCES carts(user_id) ON DELETE CASCADE,
  dish_id  text NOT NULL REFERENCES dishes(id),
  added_by text NOT NULL DEFAULT '',
  quantity integer NOT NULL CHECK (quantity BETWEEN 1 AND 20),
  added_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (user_id, dish_id, added_by)
);

CREATE TABLE IF NOT EXISTS orders (
  id            text PRIMARY KEY,
  user_id       text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  restaurant_id text NOT NULL REFERENCES restaurants(id),
  status        text NOT NULL CHECK (status IN ('PLACED','ACCEPTED','PREPARING','OUT_FOR_DELIVERY','DELIVERED','CANCELLED')),
  total_paise   integer NOT NULL,
  address       text NOT NULL,
  prep_minutes  integer NOT NULL,
  travel_minutes integer NOT NULL,
  placed_at     timestamptz NOT NULL DEFAULT now(),
  next_at       timestamptz
);
CREATE INDEX IF NOT EXISTS orders_user ON orders(user_id, placed_at DESC);
CREATE INDEX IF NOT EXISTS orders_due ON orders(next_at) WHERE next_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS order_items (
  order_id    text NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  dish_id     text NOT NULL REFERENCES dishes(id),
  name        text NOT NULL,
  price_paise integer NOT NULL,
  quantity    integer NOT NULL,
  added_by    text NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS order_items_order ON order_items(order_id);

CREATE TABLE IF NOT EXISTS order_events (
  order_id text NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  status   text NOT NULL,
  at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (order_id, status)
);

-- A confirmation is bound to one user and one exact cart (cart_hash), expires, and works once.
CREATE TABLE IF NOT EXISTS confirmations (
  id          text PRIMARY KEY,
  user_id     text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  cart_hash   text NOT NULL,
  total_paise integer NOT NULL,
  stage       smallint NOT NULL DEFAULT 1,
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz,
  order_id    text REFERENCES orders(id)
);

CREATE TABLE IF NOT EXISTS conversations (
  id         text PRIMARY KEY,
  user_id    text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  messages   jsonb NOT NULL DEFAULT '[]',
  state      jsonb NOT NULL DEFAULT '{}',
  updated_at timestamptz NOT NULL DEFAULT now()
);
`;
