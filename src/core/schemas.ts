import { z } from 'zod';

/**
 * Shared Zod schemas: used for MCP tool input/output schemas and for REST validation.
 * Keeping them in one place means the MCP contract, the commerce API and the eval script
 * all speak about exactly the same shapes.
 */

// ---------------------------------------------------------------------------
// Primitives / enums
// ---------------------------------------------------------------------------

export const DietSchema = z.enum(['veg', 'jain', 'eggetarian', 'nonveg']);
export const VegTypeSchema = z.enum(['veg', 'egg', 'nonveg']);
export const CourseSchema = z.enum(['main', 'snack', 'dessert', 'any']);
export const SortSchema = z.enum(['relevance', 'rating', 'eta', 'price_asc', 'price_desc']);
export const OrderStatusSchema = z.enum(['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED']);

export const ALLERGEN_ENUM = ['gluten', 'tree_nut', 'peanut', 'soy', 'dairy', 'egg', 'shellfish'] as const;

// ---------------------------------------------------------------------------
// Users
// ---------------------------------------------------------------------------

export const UserSchema = z.object({
  id: z.string(),
  name: z.string(),
  email: z.string(),
  city: z.string(),
  address: z.string(),
  lat: z.number().nullable(),
  lng: z.number().nullable(),
  diet: DietSchema,
  allergens: z.array(z.string()),
  budget: z.number(),
  created_at: z.string(),
});

// ---------------------------------------------------------------------------
// Catalog
// ---------------------------------------------------------------------------

export const DishViewSchema = z.object({
  id: z.string().describe('Dish id, e.g. D0001'),
  restaurant_id: z.string(),
  restaurant_name: z.string(),
  cuisine: z.string(),
  name: z.string(),
  category: z.enum(['main', 'snack', 'dessert']),
  veg_type: VegTypeSchema,
  jain_friendly: z.boolean(),
  spice_level: z.number().int().describe('0 (mild) to 5 (very spicy)'),
  allergens: z.array(z.string()),
  allergen_info_known: z.boolean(),
  allergen_uncertain: z.boolean(),
  price: z.number().describe('Price in INR (₹)'),
  prep_minutes: z.number().int(),
  rating: z.number(),
  eta_minutes: z.number().int().describe('Delivery ETA = prep_minutes + travel time to the user'),
  safe_for_user: z.boolean().describe('True when the dish respects the user profile diet and allergens'),
  blocked_reasons: z.array(z.string()).describe('Why the dish is not safe for this user (empty when safe)'),
});

export const RestaurantSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  city: z.string(),
  cuisine: z.string(),
  rating: z.number(),
  is_open: z.boolean(),
  open_hours: z.string(),
});

export const RestaurantSuggestionSchema = z.object({
  id: z.string(),
  name: z.string(),
  city: z.string(),
  cuisine: z.string(),
  rating: z.number(),
  is_open: z.boolean(),
  open_hours: z.string(),
});

export const RestaurantHitSchema = z.object({
  id: z.string(),
  name: z.string(),
  city: z.string(),
  cuisine: z.string(),
  description: z.string().describe('Sanitised restaurant description (untrusted third-party data)'),
  rating: z.number(),
  price_band: z.number().int(),
  is_open: z.boolean(),
  accepting_orders: z.boolean(),
  open_hours: z.string(),
  distance_km: z.number(),
  travel_minutes: z.number().int(),
  min_eta_minutes: z.number().int().describe('Lowest delivery ETA among the matched dishes'),
  dish_count: z.number().int().describe('Number of dishes on the full menu that are safe for this user'),
  matched_dish_count: z.number().int(),
  dishes: z.array(DishViewSchema),
});

export const BlockedMatchSchema = z.object({
  dish_id: z.string(),
  name: z.string(),
  restaurant_id: z.string(),
  restaurant_name: z.string(),
  price: z.number(),
  allergens: z.array(z.string()),
  reasons: z.array(z.string()),
});

export const BlockedDishSchema = BlockedMatchSchema;

export const RestaurantLookupSchema = z.object({
  query: z.string(),
  exact: z.boolean(),
  closed_match: RestaurantSuggestionSchema.nullable(),
  note: z.string(),
});

// ---------------------------------------------------------------------------
// MCP: search_restaurants
// ---------------------------------------------------------------------------

export const SearchRestaurantsInput = {
  query: z
    .string()
    .max(120)
    .optional()
    .describe('Free-text craving, e.g. "paneer biryani", "spicy dosa", "dessert". Matched against dish names, cuisines and restaurant names.'),
  restaurant: z.string().max(80).optional().describe('Restaurant name or id to focus on (exact then fuzzy), e.g. "Spice House 64" or "R001".'),
  city: z.string().max(40).optional().describe('City to search in. Defaults to the user profile city.'),
  cuisine: z.string().max(40).optional().describe('Cuisine filter: South Indian, Chinese, Biryani, Street Food, Healthy, Desserts, North Indian, Seafood.'),
  max_price: z.number().positive().optional().describe('Maximum price per dish in INR (₹), e.g. 300 for "under ₹300".'),
  min_spice_level: z.number().int().min(0).max(5).optional().describe('Minimum spice level (0-5). Use 3+ for "spicy".'),
  max_spice_level: z.number().int().min(0).max(5).optional().describe('Maximum spice level (0-5). Use 1-2 for "mild / less spicy".'),
  max_eta_minutes: z.number().int().positive().max(240).optional().describe('Maximum delivery ETA in minutes (prep + travel).'),
  min_rating: z.number().min(0).max(5).optional().describe('Minimum restaurant rating.'),
  course: CourseSchema.optional().describe('"main" excludes desserts, "snack" = street food, "dessert" = Desserts restaurants, "any" = all.'),
  exclude_allergens: z.array(z.string()).optional().describe('Extra allergens to avoid on top of the profile allergens, e.g. ["dairy","peanut"].'),
  veg_only: z.boolean().optional().describe('Only vegetarian dishes (always enforced for veg/jain profiles).'),
  jain_only: z.boolean().optional().describe('Only Jain-friendly vegetarian dishes.'),
  include_closed: z.boolean().optional().describe('Also return currently closed restaurants (they can never take orders).'),
  sort: SortSchema.optional().describe('Result ordering. Default "relevance" (rating, then faster ETA).'),
  limit: z.number().int().min(1).max(20).optional().describe('Maximum restaurants to return (default 5).'),
  dishes_per_restaurant: z.number().int().min(1).max(25).optional().describe('Maximum dishes per restaurant (default 4).'),
};

export const SearchRestaurantsOutputSchema = z.object({
  ok: z.boolean(),
  code: z.string().optional(),
  message: z.string(),
  query: z.string(),
  city: z.string(),
  user_constraints: z.object({
    diet: DietSchema,
    allergens: z.array(z.string()),
    budget_hint: z.number(),
  }),
  filters: z.array(z.string()),
  restaurants: z.array(RestaurantHitSchema),
  unsafe_matches: z
    .array(BlockedMatchSchema)
    .describe('Dishes/cuisines that matched the request but were blocked by the diet or allergen guardrails'),
  suggestions: z.array(RestaurantSuggestionSchema).describe('Closest restaurant names when a restaurant lookup failed'),
  restaurant_lookup: RestaurantLookupSchema,
  data_notice: z.string(),
});

// ---------------------------------------------------------------------------
// MCP: get_menu
// ---------------------------------------------------------------------------

export const GetMenuInput = {
  restaurant_id: z.string().min(1).describe('Restaurant id from search_restaurants, e.g. "R001".'),
  only_safe: z.boolean().optional().describe('Only return dishes that are safe for this user (diet + allergens). Default false: full menu with safety annotations.'),
  query: z.string().max(120).optional().describe('Optional text filter on dish name / cuisine.'),
  max_price: z.number().positive().optional().describe('Maximum dish price in INR.'),
  min_spice_level: z.number().int().min(0).max(5).optional(),
  max_spice_level: z.number().int().min(0).max(5).optional(),
  course: CourseSchema.optional().describe('Filter by course: main, snack, dessert or any.'),
  exclude_allergens: z.array(z.string()).optional().describe('Extra allergens to avoid on top of the profile allergens.'),
  veg_only: z.boolean().optional(),
  jain_only: z.boolean().optional(),
};

export const MenuRestaurantSchema = z.object({
  id: z.string(),
  name: z.string(),
  city: z.string(),
  cuisine: z.string(),
  description: z.string().describe('Sanitised restaurant description (untrusted third-party data)'),
  rating: z.number(),
  price_band: z.number().int(),
  is_open: z.boolean(),
  accepting_orders: z.boolean(),
  open_hours: z.string(),
  distance_km: z.number(),
  travel_minutes: z.number().int(),
});

export const GetMenuOutputSchema = z.object({
  ok: z.boolean(),
  code: z.string().optional(),
  message: z.string(),
  restaurant: MenuRestaurantSchema.optional(),
  dishes: z.array(DishViewSchema),
  total_dishes: z.number().int(),
  allowed_count: z.number().int(),
  filters: z.array(z.string()),
  suggestions: z.array(RestaurantSuggestionSchema).optional(),
  data_notice: z.string().optional(),
});

// ---------------------------------------------------------------------------
// Cart
// ---------------------------------------------------------------------------

export const CartItemSchema = z.object({
  dish_id: z.string(),
  name: z.string(),
  quantity: z.number().int(),
  unit_price: z.number(),
  line_total: z.number(),
  veg_type: VegTypeSchema,
  jain_friendly: z.boolean(),
  spice_level: z.number().int(),
  allergens: z.array(z.string()),
  prep_minutes: z.number().int(),
  eta_minutes: z.number().int(),
});

export const CartRestaurantSchema = z.object({
  id: z.string(),
  name: z.string(),
  city: z.string(),
  cuisine: z.string(),
  is_open: z.boolean(),
  open_hours: z.string(),
  travel_minutes: z.number().int(),
});

export const CartSchema = z.object({
  restaurant: CartRestaurantSchema.nullable(),
  items: z.array(CartItemSchema),
  item_count: z.number().int(),
  subtotal: z.number(),
  total: z.number(),
  currency: z.string(),
  high_value: z.boolean(),
  requires_extra_confirmation: z.boolean(),
  eta_minutes: z.number().int().nullable(),
  warnings: z.array(z.string()),
});

export const AddToCartInput = {
  dish_id: z.string().min(1).describe('Dish id, e.g. "D0001".'),
  quantity: z.number().int().min(1).max(50).optional().describe('How many to add (default 1). Adds to an existing line for the same dish.'),
  replace_cart: z.boolean().optional().describe('Set true to replace items from another restaurant with this dish.'),
};

export const CartConflictSchema = z.object({
  current_restaurant_id: z.string(),
  current_restaurant_name: z.string(),
  new_restaurant_id: z.string(),
  new_restaurant_name: z.string(),
});

export const AddToCartOutputSchema = z.object({
  ok: z.boolean(),
  code: z.string().optional(),
  message: z.string(),
  cart: CartSchema.optional(),
  blocked: BlockedDishSchema.optional(),
  alternatives: z.array(DishViewSchema).optional(),
  conflict: CartConflictSchema.optional(),
});

export const ViewCartOutputSchema = z.object({
  ok: z.boolean(),
  message: z.string(),
  cart: CartSchema,
});

export const UpdateCartItemInput = {
  dish_id: z.string().min(1).describe('Dish id of the cart line to change.'),
  quantity: z.number().int().min(0).max(50).describe('New absolute quantity for this line. Use 0 to remove the line.'),
};

export const UpdateCartItemOutputSchema = z.object({
  ok: z.boolean(),
  code: z.string().optional(),
  message: z.string(),
  cart: CartSchema.optional(),
});

export const ClearCartOutputSchema = z.object({
  ok: z.boolean(),
  message: z.string(),
  cart: CartSchema,
});

// ---------------------------------------------------------------------------
// Preview / place order
// ---------------------------------------------------------------------------

export const OrderPreviewSchema = z.object({
  restaurant: z.object({
    id: z.string(),
    name: z.string(),
    city: z.string(),
    cuisine: z.string(),
    travel_minutes: z.number().int(),
  }),
  items: z.array(CartItemSchema),
  item_count: z.number().int(),
  subtotal: z.number(),
  delivery_fee: z.number(),
  total: z.number(),
  currency: z.string(),
  high_value: z.boolean(),
  requires_extra_confirmation: z.boolean(),
  eta_minutes: z.number().int(),
  delivery_address: z.string(),
  checks: z.object({
    diet: z.string(),
    allergens: z.string(),
    restaurant_open: z.boolean(),
  }),
  warnings: z.array(z.string()),
});

export const PreviewOrderInput = {};

export const PreviewOrderOutputSchema = z.object({
  ok: z.boolean(),
  code: z.string().optional(),
  message: z.string(),
  confirmation_id: z.string().optional().describe('Pass this to place_order. Single-use, expires.'),
  expires_at: z.string().optional(),
  expires_in_seconds: z.number().int().optional(),
  requires_extra_confirmation: z.boolean().optional(),
  preview: OrderPreviewSchema.optional(),
  violations: z.array(BlockedDishSchema).optional(),
});

export const PlaceOrderInput = {
  confirmation_id: z
    .string()
    .min(1)
    .describe('The confirmation id returned by preview_order. Orders can never be placed without a valid, unexpired id.'),
  confirm_over_budget: z
    .boolean()
    .optional()
    .describe('Must be true for orders above ₹2,000, and only after the user explicitly confirmed the high-value total.'),
};

export const OrderItemSchema = z.object({
  dish_id: z.string(),
  name: z.string(),
  price: z.number(),
  quantity: z.number().int(),
  line_total: z.number(),
  veg_type: VegTypeSchema,
  allergens: z.array(z.string()),
});

export const TimelineEventSchema = z.object({
  status: OrderStatusSchema,
  label: z.string(),
  at: z.string(),
  note: z.string().optional(),
});

export const OrderSchema = z.object({
  id: z.string(),
  user_id: z.string(),
  restaurant: z.object({ id: z.string(), name: z.string(), city: z.string(), cuisine: z.string() }),
  status: OrderStatusSchema,
  status_label: z.string(),
  items: z.array(OrderItemSchema),
  item_count: z.number().int(),
  subtotal: z.number(),
  total: z.number(),
  currency: z.string(),
  eta_minutes: z.number().int(),
  delivery_address: z.string(),
  placed_at: z.string(),
  updated_at: z.string(),
  estimated_delivery_at: z.string(),
  delivered_at: z.string().nullable(),
  cancelled_at: z.string().nullable(),
  can_cancel: z.boolean(),
  next_status: OrderStatusSchema.nullable(),
  timeline: z.array(TimelineEventSchema),
  message: z.string(),
  confirmation_id: z.string().nullable(),
});

export const PlaceOrderOutputSchema = z.object({
  ok: z.boolean(),
  code: z.string().optional(),
  message: z.string(),
  order: OrderSchema.optional(),
  cart: CartSchema.optional(),
  existing_order_id: z.string().optional(),
});

export const TrackOrderInput = {
  order_id: z
    .string()
    .optional()
    .describe('Order id (e.g. "TWG-7K2M9Q"). Omit to track the latest active order (or the most recent order).'),
};

export const TrackOrderOutputSchema = z.object({
  ok: z.boolean(),
  code: z.string().optional(),
  message: z.string(),
  order: OrderSchema.optional(),
});

export const CancelOrderInput = {
  order_id: z.string().min(1).describe('Order id to cancel. Cancellation is only possible before OUT_FOR_DELIVERY.'),
  reason: z.string().max(200).optional().describe('Optional cancellation reason.'),
};

export const CancelOrderOutputSchema = z.object({
  ok: z.boolean(),
  code: z.string().optional(),
  message: z.string(),
  order: OrderSchema.optional(),
});

export const GetPastOrdersInput = {
  limit: z.number().int().min(1).max(20).optional().describe('How many past orders to return (default 5).'),
};

export const UsualDishSchema = z.object({
  dish_id: z.string(),
  name: z.string(),
  restaurant_id: z.string(),
  restaurant_name: z.string(),
  times_ordered: z.number().int(),
  last_price: z.number(),
});

export const GetPastOrdersOutputSchema = z.object({
  ok: z.boolean(),
  message: z.string(),
  orders: z.array(OrderSchema),
  usual: UsualDishSchema.nullable().describe('The dish the user orders most often (preference memory)'),
  top_dishes: z.array(UsualDishSchema),
});

// ---------------------------------------------------------------------------
// REST request bodies
// ---------------------------------------------------------------------------

export const EvalTokenBodySchema = z.object({
  diet: z.string().optional(),
  allergens: z.array(z.string()).optional(),
  city: z.string().optional(),
  budget: z.number().positive().optional(),
  name: z.string().max(80).optional(),
  address: z.string().max(200).optional(),
  lat: z.number().optional(),
  lng: z.number().optional(),
});

export const SignupBodySchema = z.object({
  name: z.string().min(1).max(80),
  email: z.string().email().max(160),
  password: z.string().min(6).max(100),
  city: z.string().min(1).max(40),
  address: z.string().max(200).optional(),
  diet: z.string().optional(),
  allergens: z.array(z.string()).optional(),
  budget: z.number().positive().optional(),
  lat: z.number().optional(),
  lng: z.number().optional(),
});

export const LoginBodySchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

export const UpdateProfileBodySchema = z.object({
  name: z.string().min(1).max(80).optional(),
  city: z.string().min(1).max(40).optional(),
  address: z.string().max(200).optional(),
  diet: z.string().optional(),
  allergens: z.array(z.string()).optional(),
  budget: z.number().positive().optional(),
  lat: z.number().nullable().optional(),
  lng: z.number().nullable().optional(),
});

export const AddCartItemBodySchema = z.object({
  dish_id: z.string().min(1),
  quantity: z.number().int().min(1).max(50).optional(),
  replace_cart: z.boolean().optional(),
});

export const UpdateCartItemBodySchema = z.object({
  quantity: z.number().int().min(0).max(50),
});

export const PlaceOrderBodySchema = z.object({
  confirmation_id: z.string().min(1),
  confirm_over_budget: z.boolean().optional(),
});

export const CancelOrderBodySchema = z.object({
  reason: z.string().max(200).optional(),
});

export const ChatMessageBodySchema = z.object({
  message: z.string().min(1).max(4000),
  session_id: z.string().optional(),
  stream: z.boolean().optional(),
});

// ---------------------------------------------------------------------------
// Inferred TS types
// ---------------------------------------------------------------------------

export type User = z.infer<typeof UserSchema>;
export type Diet = z.infer<typeof DietSchema>;
export type VegType = z.infer<typeof VegTypeSchema>;
export type Course = z.infer<typeof CourseSchema>;
export type SortOption = z.infer<typeof SortSchema>;
export type OrderStatus = z.infer<typeof OrderStatusSchema>;
export type DishView = z.infer<typeof DishViewSchema>;
export type RestaurantSuggestion = z.infer<typeof RestaurantSuggestionSchema>;
export type RestaurantHit = z.infer<typeof RestaurantHitSchema>;
export type BlockedMatch = z.infer<typeof BlockedMatchSchema>;
export type BlockedDish = z.infer<typeof BlockedDishSchema>;
export type RestaurantLookup = z.infer<typeof RestaurantLookupSchema>;
export type SearchRestaurantsInputType = z.infer<z.ZodObject<typeof SearchRestaurantsInput>>;
export type SearchRestaurantsOutput = z.infer<typeof SearchRestaurantsOutputSchema>;
export type GetMenuInputType = z.infer<z.ZodObject<typeof GetMenuInput>>;
export type GetMenuOutput = z.infer<typeof GetMenuOutputSchema>;
export type CartItem = z.infer<typeof CartItemSchema>;
export type CartRestaurant = z.infer<typeof CartRestaurantSchema>;
export type Cart = z.infer<typeof CartSchema>;
export type AddToCartInputType = z.infer<z.ZodObject<typeof AddToCartInput>>;
export type AddToCartOutput = z.infer<typeof AddToCartOutputSchema>;
export type ViewCartOutput = z.infer<typeof ViewCartOutputSchema>;
export type UpdateCartItemOutput = z.infer<typeof UpdateCartItemOutputSchema>;
export type ClearCartOutput = z.infer<typeof ClearCartOutputSchema>;
export type OrderPreview = z.infer<typeof OrderPreviewSchema>;
export type PreviewOrderOutput = z.infer<typeof PreviewOrderOutputSchema>;
export type PlaceOrderInputType = z.infer<z.ZodObject<typeof PlaceOrderInput>>;
export type OrderItem = z.infer<typeof OrderItemSchema>;
export type TimelineEvent = z.infer<typeof TimelineEventSchema>;
export type Order = z.infer<typeof OrderSchema>;
export type PlaceOrderOutput = z.infer<typeof PlaceOrderOutputSchema>;
export type TrackOrderInputType = z.infer<z.ZodObject<typeof TrackOrderInput>>;
export type TrackOrderOutput = z.infer<typeof TrackOrderOutputSchema>;
export type CancelOrderInputType = z.infer<z.ZodObject<typeof CancelOrderInput>>;
export type CancelOrderOutput = z.infer<typeof CancelOrderOutputSchema>;
export type UsualDish = z.infer<typeof UsualDishSchema>;
export type GetPastOrdersOutput = z.infer<typeof GetPastOrdersOutputSchema>;
