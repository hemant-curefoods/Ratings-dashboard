-- Zomato tables for Ratings & Insights — a separate pair from the Swiggy
-- outlet_master / order_reviews. Never merged with the Swiggy tables: Zomato and
-- Swiggy restaurant_ids are different number spaces and must not mix.
--
--   zomato_outlet_master  ← "Zomato" tab of the Swiggy and Zomato Master Sheet
--                           (loaded by loadZomatoOutletMaster.js). Same columns as
--                           the Swiggy outlet_master.
--   zomato_order_reviews  ← the Zomato partner order-history download (rated orders
--                           only), one row per order. restaurant_id is the key that
--                           joins it to zomato_outlet_master. Deliberately no foreign
--                           key: like Swiggy, ratings for a restaurant_id that isn't in
--                           the master yet are still stored (hidden until it's mapped)
--                           and reported, instead of being rejected.

CREATE TABLE IF NOT EXISTS zomato_outlet_master (
  restaurant_id  VARCHAR PRIMARY KEY,
  brand_name     VARCHAR,
  city           VARCHAR,
  kitchen        VARCHAR,
  zone           VARCHAR,
  sub_brand      TEXT
);

-- One row per item, like Swiggy: "1 x Chicken Biryani, 2 x Thums Up" in "Items in order"
-- becomes two rows of the same order_id, item_name "Chicken Biryani" and "Thums Up".
CREATE TABLE IF NOT EXISTS zomato_order_reviews (
  order_id                 VARCHAR NOT NULL,                   -- "Order ID"
  restaurant_id            VARCHAR NOT NULL,                   -- "Restaurant ID"
  order_placed_at          TIMESTAMPTZ,                        -- "Order Placed At"
  item_name                VARCHAR NOT NULL,                   -- one item of "Items in order"
  rating                   NUMERIC,                            -- "Rating"
  kpt_duration_minutes     NUMERIC,                            -- "KPT duration (minutes)"
  rider_wait_time_minutes  NUMERIC,                            -- "Rider wait time (minutes)"
  review                   TEXT,                               -- "Review"
  PRIMARY KEY (order_id, restaurant_id, item_name)
);

CREATE INDEX IF NOT EXISTS zomato_order_reviews_restaurant_id_idx ON zomato_order_reviews (restaurant_id);
