import type React from "react";
import {
  Users,
  FileText,
  Activity,
  Heart,
  GitFork,
  UserCheck,
  Play,
  FolderSync,
  ImageIcon,
  Network,
  ArrowUpDown,
  BookMarked,
  Sparkles,
  Database,
} from "lucide-react";

export interface Endpoint {
  id: string;
  method: string;
  path: string;
  summary: string;
  description: string;
  queryParams?: Array<{ name: string; type: string; description: string; required?: boolean }>;
  body?: string;
  response: string;
  example?: string;
}

export interface Category {
  id: string;
  name: string;
  icon: React.ComponentType<{ className?: string }>;
  description: string;
  endpoints: Endpoint[];
}

export function getApiDocsCategories(baseUrl: string): Category[] {
  return [
    {
      id: "people",
      name: "People & Core CRM",
      icon: Users,
      description: "Core CRM resources for managing contacts, personal notes, interactions, relationships, and groups.",
      endpoints: [
        {
          id: "get-people",
          method: "GET",
          path: "/api/people",
          summary: "Get all people",
          description: "Get all people with optional search query.",
          queryParams: [
            { name: "search", type: "string", description: "Search by name, company, email, or tags", required: false },
            { name: "includeRelationships", type: "boolean", description: "Include relationships in the response", required: false },
          ],
          response: `[
  {
    "id": "uuid-1",
    "firstName": "John",
    "lastName": "Doe",
    "email": "john@example.com",
    "phone": "+1234567890",
    "company": "Acme Corp",
    "title": "CEO",
    "tags": ["partner", "vip"],
    "createdAt": "2026-01-15T10:00:00Z"
  }
]`,
          example: `fetch('${baseUrl}/api/people?includeRelationships=true')
  .then(res => res.json())
  .then(data => console.log(data));`,
        },
        {
          id: "get-people-paginated",
          method: "GET",
          path: "/api/people/paginated",
          summary: "List people (paginated)",
          description: "Retrieve contacts sorted by highest relationship value or ELO score.",
          queryParams: [
            { name: "offset", type: "number", description: "Starting index position (default: 0)", required: false },
            { name: "limit", type: "number", description: "Number of records to return (default: 30, max: 100)", required: false },
            { name: "sortByElo", type: "boolean", description: "Sort by ELO score instead of relationship value", required: false },
          ],
          response: `[
  {
    "id": "uuid-1",
    "firstName": "John",
    "lastName": "Doe",
    "maxRelationshipValue": 80,
    "relationshipTypeName": "Best Friend",
    "relationshipTypeColor": "#ec4899",
    "eloScore": 1200
  }
]`,
          example: `fetch('${baseUrl}/api/people/paginated?limit=10&sortByElo=true')
  .then(res => res.json())
  .then(data => console.log(data));`,
        },
        {
          id: "get-person-flow",
          method: "GET",
          path: "/api/people/:id/flow",
          summary: "Get activity timeline flow",
          description: "Returns a unified, chronologically sorted timeline of notes and interactions for a person.",
          queryParams: [
            { name: "limit", type: "number", description: "Number of items to return (default: 20)", required: false },
            { name: "cursor", type: "string", description: "Pagination cursor token from a previous response", required: false },
          ],
          response: `{
  "items": [
    {
      "type": "note",
      "id": "note-uuid",
      "content": "Discussed partnership opportunities.",
      "createdAt": "2026-06-25T14:30:00Z"
    },
    {
      "type": "interaction",
      "id": "interaction-uuid",
      "description": "Lunch meeting",
      "date": "2026-06-24T12:00:00Z"
    }
  ],
  "nextCursor": "cursor-token-xyz"
}`,
          example: `fetch('${baseUrl}/api/people/uuid-1/flow?limit=5')
  .then(res => res.json())
  .then(data => console.log(data));`,
        },
        {
          id: "create-person",
          method: "POST",
          path: "/api/people",
          summary: "Create a person",
          description: "Create a new contact. The combination of first and last name must be unique.",
          body: `{
  "firstName": "John",
  "lastName": "Doe",
  "nickname": "Johnny",
  "maidenName": null,
  "email": "john@example.com",
  "phone": "+1234567890",
  "company": "Acme Corp",
  "title": "CEO",
  "tags": ["partner"]
}`,
          response: `{
  "id": "uuid-1",
  "firstName": "John",
  "lastName": "Doe",
  "email": "john@example.com",
  "company": "Acme Corp",
  ...
}`,
          example: `fetch('${baseUrl}/api/people', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ firstName: 'John', lastName: 'Doe' })
}).then(res => res.json());`,
        },
        {
          id: "get-notes",
          method: "GET",
          path: "/api/notes",
          summary: "Get notes",
          description: "Get all notes, or filter to notes for a specific person.",
          queryParams: [
            { name: "personId", type: "string", description: "Filter notes to a specific person ID", required: false }
          ],
          response: `[
  {
    "id": "uuid-note",
    "personId": "uuid-1",
    "personName": "John Doe",
    "content": "Follow up in July",
    "createdAt": "2026-06-20T09:00:00Z"
  }
]`,
          example: `fetch('${baseUrl}/api/notes?personId=uuid-1')
  .then(res => res.json());`,
        },
        {
          id: "create-note",
          method: "POST",
          path: "/api/notes",
          summary: "Create a note",
          description: "Create a note linked to a person.",
          body: `{
  "personId": "uuid-1",
  "content": "Discussed product roadmap."
}`,
          response: `{
  "id": "uuid-note",
  "personId": "uuid-1",
  "content": "Discussed product roadmap.",
  "createdAt": "2026-06-29T02:00:00Z"
}`,
          example: `fetch('${baseUrl}/api/notes', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ personId: 'uuid-1', content: 'Note text' })
}).then(res => res.json());`,
        },
        {
          id: "get-interactions",
          method: "GET",
          path: "/api/interactions",
          summary: "Get interactions",
          description: "Query interactions between people and groups with filters.",
          queryParams: [
            { name: "personId", type: "string", description: "Filter by person UUID", required: false },
            { name: "groupId", type: "string", description: "Filter by group UUID", required: false },
            { name: "startDate", type: "string", description: "ISO date start boundary", required: false },
            { name: "endDate", type: "string", description: "ISO date end boundary", required: false },
            { name: "count_limit", type: "number", description: "Limit response items size", required: false }
          ],
          response: `[
  {
    "id": "uuid-int",
    "peopleIds": ["uuid-1", "uuid-2"],
    "groupIds": [],
    "title": "Strategy Sync",
    "description": "Reviewed visual graphics and ELO scoring",
    "date": "2026-06-28T10:00:00Z",
    "type": {
      "id": "uuid-type",
      "name": "Meeting",
      "color": "#3b82f6",
      "value": 70
    }
  }
]`,
          example: `fetch('${baseUrl}/api/interactions?count_limit=10')
  .then(res => res.json());`,
        },
        {
          id: "get-relationships",
          method: "GET",
          path: "/api/relationships/:personId",
          summary: "Get relationships",
          description: "Get all directional and reciprocal relationships for a person.",
          queryParams: [
            { name: "count_limit", type: "number", description: "Limit number of results", required: false },
            { name: "value_limit", type: "number", description: "Filter by minimum relationship value (0-100)", required: false }
          ],
          response: `[
  {
    "id": "uuid-rel",
    "fromPersonId": "uuid-1",
    "toPersonId": "uuid-2",
    "toPerson": { "firstName": "Alice", "lastName": "Smith" },
    "type": { "name": "Partner", "value": 90, "color": "#ef4444" },
    "notes": "Spouse"
  }
]`,
          example: `fetch('${baseUrl}/api/relationships/uuid-1?value_limit=50')
  .then(res => res.json());`
        }
      ]
    },
    {
      id: "elo",
      name: "ELO Ranking System",
      icon: ArrowUpDown,
      description: "Endpoints supporting pairwise comparisons to build a relative ELO-based ranking system of contacts.",
      endpoints: [
        {
          id: "get-elo-pair",
          method: "GET",
          path: "/api/people/elo/pair",
          summary: "Get random pair for voting",
          description: "Returns two random people candidates to compare.",
          response: `[
  { "id": "uuid-1", "firstName": "John", "lastName": "Doe", "eloScore": 1200 },
  { "id": "uuid-2", "firstName": "Jane", "lastName": "Smith", "eloScore": 1180 }
]`,
          example: `fetch('${baseUrl}/api/people/elo/pair')
  .then(res => res.json());`
        },
        {
          id: "submit-elo-vote",
          method: "POST",
          path: "/api/people/elo/vote",
          summary: "Submit ELO vote match",
          description: "Submit the result of a comparison match to update both ELO scores.",
          body: `{
  "winnerId": "uuid-1",
  "loserId": "uuid-2"
}`,
          response: `{
  "success": true,
  "winnerNewElo": 1216,
  "loserNewElo": 1164
}`,
          example: `fetch('${baseUrl}/api/people/elo/vote', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ winnerId: 'uuid-1', loserId: 'uuid-2' })
}).then(res => res.json());`
        }
      ]
    },
    {
      id: "family",
      name: "Family & Lineage",
      icon: GitFork,
      description: "Manage genealogic trees, parents, children, spouses, and partnerships.",
      endpoints: [
        {
          id: "get-family-types",
          method: "GET",
          path: "/api/family-relationships/types",
          summary: "Get family relationship types",
          description: "Get all custom relationship type IDs and meta for families.",
          response: `[
  { "id": "uuid-type", "name": "Mother", "type": "mother", "color": "#ec4899" }
]`,
          example: `fetch('${baseUrl}/api/family-relationships/types')
  .then(res => res.json());`
        },
        {
          id: "get-family-tree",
          method: "GET",
          path: "/api/people/:personId/family",
          summary: "Get family tree graph data",
          description: "Get a person's family tree graph (parents, children, and spouses).",
          response: `{
  "person": { "id": "uuid-1", "firstName": "John", "lastName": "Doe" },
  "parents": [
    { "id": "uuid-mom", "firstName": "Mary", "lastName": "Doe", "relationshipId": "rel-id-1" }
  ],
  "children": [],
  "spouses": []
}`,
          example: `fetch('${baseUrl}/api/people/uuid-1/family')
  .then(res => res.json());`
        },
        {
          id: "create-lineage",
          method: "POST",
          path: "/api/family/lineage",
          summary: "Create lineage link",
          description: "Link a parent to a child in the database.",
          body: `{
  "parentId": "uuid-mom",
  "childId": "uuid-1"
}`,
          response: `{
  "id": "lineage-link-uuid",
  "parentId": "uuid-mom",
  "childId": "uuid-1"
}`,
          example: `fetch('${baseUrl}/api/family/lineage', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ parentId: 'uuid-mom', childId: 'uuid-1' })
}).then(res => res.json());`
        },
        {
          id: "create-partnership",
          method: "POST",
          path: "/api/family/partnerships",
          summary: "Create partnership link",
          description: "Link spouses, partners, or exes.",
          body: `{
  "person1Id": "uuid-1",
  "person2Id": "uuid-spouse",
  "type": "spouse",
  "isCurrent": true
}`,
          response: `{
  "id": "partnership-uuid",
  "person1Id": "uuid-1",
  "person2Id": "uuid-spouse",
  "type": "spouse",
  "isCurrent": true
}`,
          example: `fetch('${baseUrl}/api/family/partnerships', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ person1Id: 'uuid-1', person2Id: 'uuid-spouse', type: 'spouse', isCurrent: true })
}).then(res => res.json());`
        }
      ]
    },
    {
      id: "social-accounts",
      name: "Social Accounts & Posts",
      icon: Network,
      description: "Endpoints to link external profiles (Instagram, LinkedIn, Twitter) to contacts, track network follower logs, and query posts.",
      endpoints: [
        {
          id: "get-social-accounts",
          method: "GET",
          path: "/api/social-accounts",
          summary: "Get all social accounts",
          description: "Retrieve all social profiles with optional search and type filtering.",
          queryParams: [
            { name: "search", type: "string", description: "Filter by username or nickname", required: false },
            { name: "typeId", type: "string", description: "Filter by social account type UUID", required: false }
          ],
          response: `[
  {
    "id": "social-uuid",
    "username": "johndoe",
    "ownerUuid": "person-uuid-1",
    "typeId": "type-uuid-instagram",
    "currentProfile": {
      "nickname": "John D",
      "accountUrl": "https://instagram.com/johndoe",
      "imageUrl": "https://...",
      "bio": "Developer and blogger"
    }
  }
]`,
          example: `fetch('${baseUrl}/api/social-accounts?search=johndoe')
  .then(res => res.json());`
        },
        {
          id: "get-social-accounts-paginated",
          method: "GET",
          path: "/api/social-accounts/paginated",
          summary: "Get paginated social accounts",
          description: "Retrieve paginated list of social profiles.",
          queryParams: [
            { name: "offset", type: "number", description: "Starting offset index", required: false },
            { name: "limit", type: "number", description: "Number of records to return", required: false },
            { name: "search", type: "string", description: "Filter by username/nickname", required: false },
            { name: "followsYou", type: "boolean", description: "Filter to accounts that follow you", required: false }
          ],
          response: `[ ... ]`,
          example: `fetch('${baseUrl}/api/social-accounts/paginated?limit=10&followsYou=true')
  .then(res => res.json());`
        },
        {
          id: "get-social-followers",
          method: "GET",
          path: "/api/social-accounts/:id/followers",
          summary: "Get account followers",
          description: "Get list of followers based on recorded social graph network state.",
          response: `[
  { "id": "follower-social-uuid", "username": "alice_s", "nickname": "Alice" }
]`,
          example: `fetch('${baseUrl}/api/social-accounts/social-uuid/followers')
  .then(res => res.json());`
        },
        {
          id: "get-social-posts",
          method: "GET",
          path: "/api/social-accounts/:id/posts",
          summary: "Get account posts",
          description: "Retrieve posts scraped or imported for a social account.",
          response: `[
  {
    "id": "post-uuid",
    "content": "Had a great time presenting at the tech conference!",
    "postUrl": "https://instagram.com/p/abc123xyz",
    "timestamp": "2026-06-25T15:00:00Z",
    "mediaUrl": "https://..."
  }
]`,
          example: `fetch('${baseUrl}/api/social-accounts/social-uuid/posts')
  .then(res => res.json());`
        },
        {
          id: "create-social-post",
          method: "POST",
          path: "/api/social-accounts/:id/posts",
          summary: "Create a social post",
          description: "Save a new post structure for a social account.",
          body: `{
  "content": "New post caption text",
  "postUrl": "https://instagram.com/p/newpost123",
  "mediaUrl": "https://...",
  "timestamp": "2026-06-29T02:00:00Z"
}`,
          response: `{
  "id": "post-uuid",
  "socialAccountId": "social-uuid",
  "content": "New post caption text",
  ...
}`,
          example: `fetch('${baseUrl}/api/social-accounts/social-uuid/posts', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ content: 'Post content' })
}).then(res => res.json());`
        }
      ]
    },
    {
      id: "matching",
      name: "Account Matching",
      icon: UserCheck,
      description: "Automated utilities to resolve unmatched CRM contacts and connect them to candidate profiles using name similarity algorithm scoring.",
      endpoints: [
        {
          id: "get-matching-next",
          method: "GET",
          path: "/api/account-matching/next",
          summary: "Get next unmatched contact",
          description: "Returns the next contact with no connected social profiles, alongside candidate matching social profiles.",
          queryParams: [
            { name: "skip", type: "string", description: "Comma-separated list of person UUIDs to temporarily bypass", required: false }
          ],
          response: `{
  "person": { "id": "uuid-1", "firstName": "Alice", "lastName": "Smith" },
  "candidates": [
    { "id": "candidate-uuid", "username": "alicesmith", "matchScore": 140, "typeName": "instagram" }
  ]
}`,
          example: `fetch('${baseUrl}/api/account-matching/next')
  .then(res => res.json());`
        },
        {
          id: "connect-matching",
          method: "POST",
          path: "/api/account-matching/connect",
          summary: "Connect contact to accounts",
          description: "Saves links between a person and social profile IDs. Syncs profile images automatically.",
          body: `{
  "personId": "uuid-1",
  "socialAccountIds": ["candidate-uuid"]
}`,
          response: `{ "success": true }`,
          example: `fetch('${baseUrl}/api/account-matching/connect', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ personId: 'uuid-1', socialAccountIds: ['candidate-uuid'] })
}).then(res => res.json());`
        },
        {
          id: "ignore-matching",
          method: "POST",
          path: "/api/account-matching/ignore",
          summary: "Mark as having no social media",
          description: "Flags contact as having no social media to permanently filter them out of matching queues.",
          body: `{
  "personId": "uuid-1"
}`,
          response: `{ "success": true }`,
          example: `fetch('${baseUrl}/api/account-matching/ignore', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ personId: 'uuid-1' })
}).then(res => res.json());`
        }
      ]
    },
    {
      id: "tasks",
      name: "Tasks & Workers",
      icon: Play,
      description: "Manage background asynchronous tasks (image scraping, follower count syncing, bulk data processing).",
      endpoints: [
        {
          id: "get-current-tasks",
          method: "GET",
          path: "/api/tasks/current",
          summary: "List current / active tasks",
          description: "Get active (pending, in_progress) and recently completed tasks for real-time tracking.",
          response: `[
  {
    "id": "task-uuid-1",
    "type": "scrape-profile-pics",
    "status": "in_progress",
    "progress": 45,
    "createdAt": "2026-06-28T09:00:00Z"
  }
]`,
          example: `fetch('${baseUrl}/api/tasks/current')
  .then(res => res.json());`
        },
        {
          id: "get-tasks",
          method: "GET",
          path: "/api/tasks",
          summary: "List background tasks",
          description: "Get tasks lists matching state query filters.",
          response: `[
  {
    "id": "task-uuid-1",
    "type": "scrape-profile-pics",
    "status": "completed",
    "progress": 100,
    "createdAt": "2026-06-28T09:00:00Z"
  }
]`,
          example: `fetch('${baseUrl}/api/tasks')
  .then(res => res.json());`
        },
        {
          id: "get-worker-status",
          method: "GET",
          path: "/api/tasks/worker-status",
          summary: "Get task runner status",
          description: "Retrieve worker daemon load and processing state.",
          response: `{
  "status": "idle",
  "activeTasksCount": 0,
  "lastPoll": "2026-06-29T02:30:00Z"
}`,
          example: `fetch('${baseUrl}/api/tasks/worker-status')
  .then(res => res.json());`
        },
        {
          id: "cancel-task",
          method: "DELETE",
          path: "/api/tasks/:id",
          summary: "Cancel background task",
          description: "Revoke or stop an active or scheduled task process.",
          response: `{ "success": true }`,
          example: `fetch('${baseUrl}/api/tasks/task-uuid-1', { method: 'DELETE' })
  .then(res => res.json());`
        }
      ]
    },
    {
      id: "data",
      name: "Data Management",
      icon: FolderSync,
      description: "Import and export full application databases or platform spreadsheets in XML, CSV, and VCF formats.",
      endpoints: [
        {
          id: "export-xml",
          method: "GET",
          path: "/api/export-xml",
          summary: "Export full backup XML",
          description: "Generates download containing users, people, links, notes, interaction histories, and types.",
          queryParams: [
            { name: "includeHistory", type: "boolean", description: "Include deep follower logs & version state logs", required: false }
          ],
          response: `<!-- Returns file attachment Content-Type: application/xml -->
<prm_backup version="2.0">
  <people>
    <person id="uuid-1" firstName="John" lastName="Doe" />
  </people>
</prm_backup>`,
          example: `// Redirect browser to trigger file download
window.location.href = '${baseUrl}/api/export-xml?includeHistory=true';`
        },
        {
          id: "import-xml",
          method: "POST",
          path: "/api/import-xml",
          summary: "Import XML database",
          description: "Overwrites or merges backup xml structure. Dedupes people by name.",
          body: `// Multipart Form Data File upload
// field name: 'xml'`,
          response: `{
  "success": true,
  "imported": { "people": 25, "notes": 50, "relationships": 12 },
  "skipped": { "people": 3 }
}`,
          example: `// Construct FormData and post file
const formData = new FormData();
formData.append('xml', fileInput.files[0]);
fetch('${baseUrl}/api/import-xml', {
  method: 'POST',
  body: formData
}).then(res => res.json());`
        },
        {
          id: "import-instagram",
          method: "POST",
          path: "/api/import-instagram",
          summary: "Import Instagram export CSV",
          description: "Uploads followers/following exported tables. Maps network links and schedules avatar imports.",
          body: `// Multipart Form Data Fields:
// - csv: file
// - accountId: string (socialAccountUuid)
// - importType: 'followers' | 'following'
// - forceUpdateImages: boolean (optional)`,
          response: `{
  "success": true,
  "imported": 142,
  "updated": 15,
  "total": 157
}`,
          example: `const formData = new FormData();
formData.append('csv', fileInput.files[0]);
formData.append('accountId', 'social-uuid-1');
formData.append('importType', 'followers');
fetch('${baseUrl}/api/import-instagram', {
  method: 'POST',
  body: formData
}).then(res => res.json());`
        }
      ]
    },
    {
      id: "search-graph",
      name: "Search & Graphs",
      icon: Network,
      description: "Query graph rendering maps (SVG, 3D Canvas force-directed charts) and global mega-search engines.",
      endpoints: [
        {
          id: "mega-search",
          method: "GET",
          path: "/api/mega-search",
          summary: "Advanced mega search",
          description: "Search dynamically across people, groups, interactions, notes, and profiles at once.",
          queryParams: [
            { name: "q", type: "string", description: "Search query query string", required: true },
            { name: "includePeople", type: "boolean", description: "Include contacts results (default: true)", required: false },
            { name: "includeNotes", type: "boolean", description: "Include notes results (default: true)", required: false },
            { name: "includeSocialProfiles", type: "boolean", description: "Include social profiles results (default: true)", required: false }
          ],
          response: `{
  "people": [ ... ],
  "groups": [ ... ],
  "interactions": [ ... ],
  "notes": [ ... ],
  "socialProfiles": [ ... ]
}`,
          example: `fetch('${baseUrl}/api/mega-search?q=project%20alpha')
  .then(res => res.json());`
        },
        {
          id: "get-social-graph",
          method: "POST",
          path: "/api/social-graph",
          summary: "Get computed network graph data",
          description: "Resolve node connections, grouping links, cluster hubs, and highlights configuration parameters.",
          body: `{
  "hideOrphans": true,
  "minConnections": 1,
  "mode": "default",
  "highlightedAccountId": null
}`,
          response: `{
  "nodes": [
    { "id": "node-1", "label": "johndoe", "val": 3, "color": "#e1306c" }
  ],
  "links": [
    { "source": "node-1", "target": "node-2" }
  ]
}`,
          example: `fetch('${baseUrl}/api/social-graph', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ hideOrphans: true })
}).then(res => res.json());`
        }
      ]
    },
    {
      id: "images",
      name: "Image Management",
      icon: ImageIcon,
      description: "Manage avatar pictures, local media caches, and trigger image-passing cascades.",
      endpoints: [
        {
          id: "upload-image",
          method: "POST",
          path: "/api/upload-image",
          summary: "Upload image file",
          description: "Uploads an image file to local storage or AWS S3.",
          body: `// Multipart Form Data:
// - image: file`,
          response: `{
  "imageUrl": "/api/images/photo-17195438.jpg"
}`,
          example: `const formData = new FormData();
formData.append('image', fileInput.files[0]);
fetch('${baseUrl}/api/upload-image', {
  method: 'POST',
  body: formData
}).then(res => res.json());`
        },
        {
          id: "image-pass-in",
          method: "POST",
          path: "/api/image-pass-in",
          summary: "Trigger image pass-in utility",
          description: "Automatically populates profile photos for contacts missing them if they are connected to social accounts that have valid pictures.",
          response: `{
  "totalPeopleWithoutImages": 24,
  "updated": 12,
  "skipped": 4,
  "updates": [
    { "personId": "uuid-1", "personName": "Alice Smith", "imageUrl": "https://..." }
  ]
}`,
          example: `fetch('${baseUrl}/api/image-pass-in', { method: 'POST' })
  .then(res => res.json());`
        }
      ]
    },
    {
      id: "metadata",
      name: "Metadata & Types",
      icon: BookMarked,
      description: "Manage customized category attributes, connection values, colors, and type registries.",
      endpoints: [
        {
          id: "get-social-account-types",
          method: "GET",
          path: "/api/social-account-types",
          summary: "List platform types",
          description: "Retrieve platforms configured (e.g. instagram, twitter, linkedin).",
          response: `[
  { "id": "instagram-type-uuid", "name": "instagram", "color": "#e1306c" }
]`,
          example: `fetch('${baseUrl}/api/social-account-types')
  .then(res => res.json());`
        },
        {
          id: "get-relationship-types",
          method: "GET",
          path: "/api/relationship-types",
          summary: "List relationship types",
          description: "Get customizable relation weights and attributes.",
          response: `[
  { "id": "type-uuid", "name": "Colleague", "value": 30, "color": "#f59e0b" }
]`,
          example: `fetch('${baseUrl}/api/relationship-types')
  .then(res => res.json());`
        }
      ]
    },
    {
      id: "vector",
      name: "Vector Storage & Qdrant",
      icon: Database,
      description: "Manage Qdrant vector database integration, Universal Vectorization across 8 entity types, and App Knowledge Base RAG.",
      endpoints: [
        {
          id: "get-vector-settings",
          method: "GET",
          path: "/api/vector/settings",
          summary: "Get vector settings",
          description: "Retrieve Qdrant connection configuration and embedding model status.",
          response: `{
  "enabled": true,
  "qdrantUrl": "http://localhost:6333",
  "hasApiKey": false,
  "collectionName": "prm_daily_notes",
  "embeddingModel": "nomic-embed-text:latest"
}`,
          example: `fetch('${baseUrl}/api/vector/settings')
  .then(res => res.json());`
        },
        {
          id: "test-vector-connection",
          method: "POST",
          path: "/api/vector/test",
          summary: "Test Qdrant connection",
          description: "Verify network connectivity and collection health against Qdrant.",
          response: `{
  "ok": true,
  "message": "Connected to Qdrant successfully."
}`,
          example: `fetch('${baseUrl}/api/vector/test', { method: 'POST' })
  .then(res => res.json());`
        },
        {
          id: "universal-search",
          method: "POST",
          path: "/api/vector/universal/search",
          summary: "Super Search (Universal semantic search)",
          description: "Execute cosine similarity search across people, notes, interactions, social accounts, posts, stories, message chunks, and images.",
          body: `{
  "query": "machine learning",
  "typeFilter": ["person", "post"],
  "limit": 20,
  "minScore": 0.3
}`,
          response: `{
  "results": [
    {
      "entityId": "uuid-1",
      "type": "person",
      "title": "Jane Doe",
      "snippet": "Senior AI Researcher at TechLab...",
      "score": 0.884
    }
  ]
}`,
          example: `fetch('${baseUrl}/api/vector/universal/search', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ query: 'machine learning', limit: 10 })
}).then(res => res.json());`
        },
        {
          id: "universal-vectorize-all",
          method: "POST",
          path: "/api/vector/universal/vectorize-all",
          summary: "Vectorize all entities",
          description: "Starts a background run that embeds and indexes all unindexed entities into the universal Qdrant collection (202; 409 if one is already running). Poll GET /api/vector/universal/progress; cancel with POST /api/vector/universal/stop.",
          response: `{
  "ok": true,
  "running": true,
  "stopRequested": false,
  "processed": 0,
  "failed": 0,
  "total": 384,
  "errors": []
}`,
          example: `fetch('${baseUrl}/api/vector/universal/vectorize-all', { method: 'POST' })
  .then(res => res.json());`
        },
        {
          id: "universal-resync-entity",
          method: "POST",
          path: "/api/vector/universal/:type/:id/resync",
          summary: "Resync one entity's vector",
          description: "Deletes the entity's point and re-adds it if still eligible. type: person, image, note, interaction, social_account, post, story, daily_note, ai_chat, or conversation (rebuilds its message chunks). Edits already resync automatically.",
          response: `{ "result": "upserted" }`,
          example: `fetch('${baseUrl}/api/vector/universal/post/POST_ID/resync', { method: 'POST' })
  .then(res => res.json());`
        },
        {
          id: "universal-delete-entity",
          method: "DELETE",
          path: "/api/vector/universal/:type/:id",
          summary: "Delete one entity's vector",
          description: "Removes the entity's point and clears its sync status (conversation drops all its message chunks). The next Vectorize Everything re-adds it if still eligible.",
          response: `{ "result": "removed" }`,
          example: `fetch('${baseUrl}/api/vector/universal/conversation/CONVERSATION_ID', { method: 'DELETE' })
  .then(res => res.json());`
        },
        {
          id: "message-chunk-link",
          method: "GET",
          path: "/api/message-chunks/:id",
          summary: "Resolve a message chunk link",
          description: "Where a message_chunk search hit links to: the me user's Messages tab if they are in the chat, else the first linked person's. Includes the chunk's message ids for highlighting. 404 once a rebuild replaced the chunk.",
          response: `{
  "conversationId": "uuid",
  "messageIds": ["uuid-1", "uuid-2"],
  "newerCount": 130,
  "href": "/me?tab=messages&conversation=uuid&chunk=uuid"
}`,
          example: `fetch('${baseUrl}/api/message-chunks/CHUNK_ID')
  .then(res => res.json());`
        },
        {
          id: "app-knowledge-search",
          method: "GET",
          path: "/api/vector/app-knowledge/search",
          summary: "Search app knowledge base",
          description: "Semantic search into PRM documentation for RAG chat assistants.",
          queryParams: [
            { name: "q", type: "string", description: "Documentation question or topic", required: true },
            { name: "limit", type: "number", description: "Maximum results (default: 3)", required: false }
          ],
          response: `{
  "results": [
    {
      "title": "APPLICATION DATA EXPORT/IMPORT",
      "route": "/settings/import-export/application",
      "content": "Export All Data downloads your entire database...",
      "score": 0.912
    }
  ]
}`,
          example: `fetch('${baseUrl}/api/vector/app-knowledge/search?q=how%20to%20export')
  .then(res => res.json());`
        }
      ]
    },
    {
      id: "ai-tools",
      name: "AI & Intelligence",
      icon: Sparkles,
      description: "Multi-provider LLM chat engine (Ollama and OpenAI-compatible), function-calling tools with execution mode gates, Whisper speech-to-text, and image descriptions.",
      endpoints: [
        {
          id: "ai-provider-test",
          method: "POST",
          path: "/api/ai/providers/test",
          summary: "Test an AI provider",
          description: "Checks connectivity to an Ollama or OpenAI-compatible provider and counts its models. Pass a saved provider's id, or kind + baseUrl to test unsaved values.",
          body: `{
  "kind": "ollama",
  "baseUrl": "http://localhost:11434"
}`,
          response: `{
  "ok": true,
  "modelCount": 4,
  "message": "Connected. 4 models available."
}`,
          example: `fetch('${baseUrl}/api/ai/providers/test', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ kind: 'ollama', baseUrl: 'http://localhost:11434' })
}).then(res => res.json());`
        },
        {
          id: "ai-chat-stream",
          method: "GET",
          path: "/api/ai/chat/stream",
          summary: "Stream agentic chat (SSE)",
          description: "Initiate Server-Sent Events stream for AI chat with multi-step tool calls and thoughts.",
          queryParams: [
            { name: "message", type: "string", description: "User message prompt", required: true },
            { name: "chatId", type: "string", description: "Optional conversation ID", required: false }
          ],
          response: `// Server-Sent Events stream:
// event: thought\\ndata: "Analyzing contact history..."\\n\\n
// event: chunk\\ndata: "Based on your notes..."\\n\\n
// event: done\\ndata: {"ok":true}\\n\\n`,
          example: `const eventSource = new EventSource('${baseUrl}/api/ai/chat/stream?message=hello');
eventSource.onmessage = (e) => console.log(e.data);`
        },
        {
          id: "ai-transcribe-audio",
          method: "POST",
          path: "/api/ai/transcribe-audio",
          summary: "Transcribe audio (Whisper)",
          description: "Transcribes an uploaded audio file using PRM-Compute's built-in Whisper.",
          body: `// Multipart Form Data:
// - audio: file (wav, mp3, m4a, webm)
// - language: string (optional, e.g. "en")`,
          response: `{
  "text": "Meeting with Sarah about Q3 roadmap."
}`,
          example: `const formData = new FormData();
formData.append('audio', audioFile);
fetch('${baseUrl}/api/ai/transcribe-audio', {
  method: 'POST',
  body: formData
}).then(res => res.json());`
        },
        {
          id: "ai-describe-image",
          method: "POST",
          path: "/api/ai/describe-image",
          summary: "Describe image with vision model",
          description: "Generates semantic captions and label tags for a photo.",
          body: `// Multipart Form Data:
// - image: file`,
          response: `{
  "description": "Two colleagues collaborating at a whiteboard in an office.",
  "labels": ["people", "office", "collaboration"]
}`,
          example: `const formData = new FormData();
formData.append('image', imageFile);
fetch('${baseUrl}/api/ai/describe-image', {
  method: 'POST',
  body: formData
}).then(res => res.json());`
        }
      ]
    },
    {
      id: "stories-tracking",
      name: "Instagram Stories & Tracking",
      icon: Activity,
      description: "Query active stories, inspect historical profile version changes, and manage automated tracking.",
      endpoints: [
        {
          id: "get-account-stories",
          method: "GET",
          path: "/api/social-accounts/:id/stories",
          summary: "Get account stories",
          description: "Retrieve stories recorded for a social profile.",
          queryParams: [
            { name: "activeOnly", type: "boolean", description: "Filter to non-expired stories (default: true)", required: false }
          ],
          response: `[
  {
    "id": "story-uuid-1",
    "socialAccountId": "account-uuid",
    "mediaUrl": "/uploads/stories/story1.jpg",
    "mediaType": "image",
    "postedAt": "2026-09-16T18:00:00Z",
    "expiresAt": "2026-09-17T18:00:00Z"
  }
]`,
          example: `fetch('${baseUrl}/api/social-accounts/account-uuid/stories?activeOnly=true')
  .then(res => res.json());`
        },
        {
          id: "get-account-history",
          method: "GET",
          path: "/api/social-accounts/:id/history",
          summary: "Get profile version history",
          description: "Returns past snapshots of bios, nicknames, and follower counts.",
          response: `[
  {
    "id": "version-uuid-1",
    "nickname": "John D",
    "bio": "Software developer",
    "followersCount": 1820,
    "recordedAt": "2026-08-01T12:00:00Z"
  }
]`,
          example: `fetch('${baseUrl}/api/social-accounts/account-uuid/history')
  .then(res => res.json());`
        },
        {
          id: "get-tracking-accounts",
          method: "GET",
          path: "/api/tracking/accounts",
          summary: "List tracked accounts",
          description: "Get all accounts configured for automated scraping and audits.",
          response: `[
  {
    "id": "tracking-uuid-1",
    "socialAccountId": "account-uuid",
    "interestLevel": "high",
    "trackStories": true,
    "intervalHours": 24
  }
]`,
          example: `fetch('${baseUrl}/api/tracking/accounts')
  .then(res => res.json());`
        },
        {
          id: "create-tracking-account",
          method: "POST",
          path: "/api/tracking/accounts",
          summary: "Configure account tracking",
          description: "Enroll a social account into recurring automated tracking.",
          body: `{
  "socialAccountId": "account-uuid",
  "interestLevel": "high",
  "trackStories": true,
  "intervalHours": 24
}`,
          response: `{
  "id": "tracking-uuid-1",
  "socialAccountId": "account-uuid",
  "interestLevel": "high"
}`,
          example: `fetch('${baseUrl}/api/tracking/accounts', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ socialAccountId: 'account-uuid', interestLevel: 'high' })
}).then(res => res.json());`
        }
      ]
    }
  ];
}
