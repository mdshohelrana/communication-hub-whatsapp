using System;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace UnifiedMessaging.Api.Data.Migrations
{
    /// <inheritdoc />
    public partial class FollowedItemsAndGroupPosts : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.AddColumn<string>(
                name: "GroupUrn",
                table: "Posts",
                type: "text",
                nullable: true);

            migrationBuilder.CreateTable(
                name: "FollowedItems",
                columns: table => new
                {
                    Id = table.Column<Guid>(type: "uuid", nullable: false),
                    AccountId = table.Column<Guid>(type: "uuid", nullable: false),
                    Provider = table.Column<string>(type: "text", nullable: false),
                    Kind = table.Column<string>(type: "text", nullable: false),
                    ProviderItemId = table.Column<string>(type: "text", nullable: false),
                    ParentId = table.Column<string>(type: "text", nullable: true),
                    Title = table.Column<string>(type: "text", nullable: true),
                    Url = table.Column<string>(type: "text", nullable: true),
                    RawJson = table.Column<string>(type: "text", nullable: true),
                    DetectedAt = table.Column<DateTime>(type: "timestamp with time zone", nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("PK_FollowedItems", x => x.Id);
                    table.ForeignKey(
                        name: "FK_FollowedItems_Accounts_AccountId",
                        column: x => x.AccountId,
                        principalTable: "Accounts",
                        principalColumn: "Id",
                        onDelete: ReferentialAction.Cascade);
                });

            migrationBuilder.CreateTable(
                name: "FollowScopes",
                columns: table => new
                {
                    Id = table.Column<Guid>(type: "uuid", nullable: false),
                    AccountId = table.Column<Guid>(type: "uuid", nullable: false),
                    Scope = table.Column<string>(type: "text", nullable: false),
                    CreatedAt = table.Column<DateTime>(type: "timestamp with time zone", nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("PK_FollowScopes", x => x.Id);
                    table.ForeignKey(
                        name: "FK_FollowScopes_Accounts_AccountId",
                        column: x => x.AccountId,
                        principalTable: "Accounts",
                        principalColumn: "Id",
                        onDelete: ReferentialAction.Cascade);
                });

            migrationBuilder.CreateIndex(
                name: "IX_Posts_AccountId_GroupUrn",
                table: "Posts",
                columns: new[] { "AccountId", "GroupUrn" });

            migrationBuilder.CreateIndex(
                name: "IX_FollowedItems_AccountId_Kind_ParentId",
                table: "FollowedItems",
                columns: new[] { "AccountId", "Kind", "ParentId" });

            migrationBuilder.CreateIndex(
                name: "IX_FollowedItems_AccountId_Kind_ProviderItemId",
                table: "FollowedItems",
                columns: new[] { "AccountId", "Kind", "ProviderItemId" },
                unique: true);

            migrationBuilder.CreateIndex(
                name: "IX_FollowScopes_AccountId_Scope",
                table: "FollowScopes",
                columns: new[] { "AccountId", "Scope" },
                unique: true);
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropTable(
                name: "FollowedItems");

            migrationBuilder.DropTable(
                name: "FollowScopes");

            migrationBuilder.DropIndex(
                name: "IX_Posts_AccountId_GroupUrn",
                table: "Posts");

            migrationBuilder.DropColumn(
                name: "GroupUrn",
                table: "Posts");
        }
    }
}
